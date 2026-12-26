// SPDX-License-Identifier: MIT
// Isolated repairs must never lose, rewrite, or corrupt anything the user already had on disk.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInIsolatedWorktree } from "../../src/drivers/worktree.js";

const DIRTY_FILES = 300;

describe("runInIsolatedWorktree", () => {
  let cwd: string;

  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=t@example.invalid", ...args], {
      cwd,
      encoding: "utf8",
    });
  const write = (path: string, data: string | Buffer) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), data);
  };
  const read = (path: string) => readFileSync(join(cwd, path), "utf8");
  const seed = (files: Record<string, string | Buffer>) => {
    for (const [path, data] of Object.entries(files)) write(path, data);
    git("add", ".");
    git("commit", "-qm", "seed");
  };
  const isolate = (edit: (dir: string) => void, signal?: AbortSignal) =>
    runInIsolatedWorktree(
      {
        repoRoot: cwd,
        jobName: "unit",
        command: "npm test",
        script: ["npm test"],
        errorLog: "fail",
        attempt: 1,
        promptOverride: null,
      },
      30_000,
      signal,
      async (dir) => {
        edit(dir);
        return { applied: true, reason: "fixed", driverLog: "" };
      },
    );
  const expectNoResidue = () => {
    expect(readdirSync(cwd).filter((name) => name.startsWith(".pulse-"))).toEqual([]);
    expect(git("worktree", "list").trim().split("\n")).toHaveLength(1);
  };

  beforeEach(() => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), "pulse-worktree-")));
    git("init", "-q");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("keeps unrelated uncommitted edits on disk throughout a repair and a mid-apply cancel", async () => {
    const paths = Array.from({ length: DIRTY_FILES }, (_, i) => `f/${i}.txt`);
    seed({ "app.ts": "broken\n", ...Object.fromEntries(paths.map((p) => [p, "old\n"])) });
    for (const path of paths) write(path, "old\nMINE\n");
    const intact = (path: string) => existsSync(join(cwd, path)) && read(path).includes("MINE");

    const controller = new AbortController();
    let everDisturbed = false;
    const watch = setInterval(() => {
      if (!intact("f/0.txt")) everDisturbed = true;
      if (everDisturbed) controller.abort();
    }, 1);
    try {
      await isolate((dir) => writeFileSync(join(dir, "app.ts"), "fixed\n"), controller.signal);
    } finally {
      clearInterval(watch);
    }
    expect(paths.filter((path) => !intact(path))).toEqual([]);
    expect(everDisturbed).toBe(false);
    expect(read("app.ts")).toBe("fixed\n");
    expectNoResidue();
  });

  it("changes nothing when cancelled at any point before the edits land", async () => {
    seed({ "app.ts": "broken\n", "notes.ts": "old\n" });
    write("notes.ts", "mine\n");
    for (const delay of [0, 15, 40, 80, 120]) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), delay);
      const res = await isolate(
        (dir) => writeFileSync(join(dir, "app.ts"), "fixed\n"),
        controller.signal,
      );
      clearTimeout(timer);
      expect(read("notes.ts")).toBe("mine\n");
      expect(read("app.ts")).toBe(res.applied ? "fixed\n" : "broken\n");
      write("app.ts", "broken\n");
    }
    expectNoResidue();
  });

  it("leaves no worktree registration behind when cancelled while Git creates it", async () => {
    seed({ "app.ts": "x\n" });
    // Pause Git halfway through `worktree add`, while it still holds the lock on the registration.
    const bin = join(cwd, ".git/fake-bin");
    const registering = join(bin, "registering");
    const resume = join(bin, "resume");
    const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
case " $* " in *" worktree add "*) ;; *) exec "${realGit}" "$@" ;; esac
"${realGit}" "$@" || exit
for registration in "${cwd}"/.git/worktrees/*; do lock="$registration/locked"; done
echo initializing > "$lock"
: > "${registering}"
until [ -e "${resume}" ]; do sleep 0.01; done
rm "$lock"
`,
      { mode: 0o700 },
    );
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);

    const controller = new AbortController();
    const repair = isolate(() => {}, controller.signal);
    try {
      await vi.waitFor(() => expect(existsSync(registering)).toBe(true), { timeout: 4_000 });
    } finally {
      // Let the paused Git finish even when the wait fails, before teardown removes its files.
      controller.abort();
      writeFileSync(resume, "");
      await repair;
    }
    expect(await repair).toMatchObject({ applied: false, failureCode: "aborted" });
    expectNoResidue();
  });

  it("preserves non-UTF-8 bytes in new lines, surrounding context, and staged edits", async () => {
    const latin1 = Buffer.from("caf\xe9\nx\n", "latin1");
    const edited = Buffer.from("caf\xe9\nx\nna\xefve\n", "latin1");
    seed({ "context.txt": latin1, "plain.txt": "x\n", "staged.txt": latin1 });
    const staged = Buffer.from("caf\xe9 stag\xe9\n", "latin1");
    write("staged.txt", staged);
    git("add", "staged.txt");

    const res = await isolate((dir) => {
      expect(readFileSync(join(dir, "staged.txt"))).toEqual(staged);
      writeFileSync(join(dir, "context.txt"), edited);
      writeFileSync(join(dir, "plain.txt"), edited);
    });
    expect(res.applied, res.reason).toBe(true);
    expect(readFileSync(join(cwd, "context.txt"))).toEqual(edited);
    expect(readFileSync(join(cwd, "plain.txt"))).toEqual(edited);
    expect(readFileSync(join(cwd, "staged.txt"))).toEqual(staged);
  });

  describe("with a required filter such as Git LFS", () => {
    beforeEach(() => {
      seed({ ".gitattributes": "*.bin filter=lfs -text\n", "a.bin": "pointer\n", "app.ts": "x\n" });
      git("config", "filter.lfs.required", "true");
      git("config", "filter.lfs.clean", "false");
      git("config", "filter.lfs.smudge", "false");
    });

    it("still isolates and applies edits to ordinary files", async () => {
      const res = await isolate((dir) => writeFileSync(join(dir, "app.ts"), "fixed\n"));
      expect(res.applied, res.reason).toBe(true);
      expect(read("app.ts")).toBe("fixed\n");
    });

    it("refuses to replace filtered content with an edited pointer", async () => {
      git("update-index", "--assume-unchanged", "a.bin");
      write("a.bin", "REAL LARGE CONTENT\n");
      const res = await isolate((dir) => writeFileSync(join(dir, "a.bin"), "edited pointer\n"));
      expect(res.applied).toBe(false);
      expect(res.reason).toContain("a.bin");
      expect(read("a.bin")).toBe("REAL LARGE CONTENT\n");
    });
  });

  it("applies edits on top of dirty files, and handles adds, deletes, and modes", async () => {
    seed({ "both.ts": "1\n2\n", "gone/only.ts": "x\n", "run.sh": "echo\n", "secret.ts": "s\n" });
    write("both.ts", "1\n2\nuser\n");
    chmodSync(join(cwd, "secret.ts"), 0o600);
    const res = await isolate((dir) => {
      expect(readFileSync(join(dir, "both.ts"), "utf8")).toBe("1\n2\nuser\n");
      writeFileSync(join(dir, "both.ts"), "agent\n2\nuser\n");
      rmSync(join(dir, "gone"), { recursive: true });
      mkdirSync(join(dir, "new/deep"), { recursive: true });
      writeFileSync(join(dir, "new/deep/file.ts"), "n\n");
      chmodSync(join(dir, "run.sh"), 0o755);
      writeFileSync(join(dir, "secret.ts"), "t\n");
    });
    expect(res.applied, res.reason).toBe(true);
    expect(read("both.ts")).toBe("agent\n2\nuser\n");
    expect(existsSync(join(cwd, "gone"))).toBe(false);
    expect(read("new/deep/file.ts")).toBe("n\n");
    expect(statSync(join(cwd, "run.sh")).mode & 0o111).not.toBe(0);
    expect(read("secret.ts")).toBe("t\n");
    expect(statSync(join(cwd, "secret.ts")).mode & 0o777).toBe(0o600);
    expectNoResidue();
  });

  it("carries user deletions into the worktree without treating them as agent edits", async () => {
    seed({ "app.ts": "x\n", "old.ts": "x\n" });
    rmSync(join(cwd, "old.ts"));
    const res = await isolate((dir) => {
      expect(existsSync(join(dir, "old.ts"))).toBe(false);
      writeFileSync(join(dir, "app.ts"), "fixed\n");
    });
    expect(res.applied, res.reason).toBe(true);
    expect(existsSync(join(cwd, "old.ts"))).toBe(false);
  });

  it("replaces a file with a directory of the same name, and a directory with a file", async () => {
    seed({ mod: "x\n", "pkg/index.ts": "x\n" });
    const res = await isolate((dir) => {
      rmSync(join(dir, "mod"));
      mkdirSync(join(dir, "mod"));
      writeFileSync(join(dir, "mod/index.ts"), "y\n");
      rmSync(join(dir, "pkg"), { recursive: true });
      writeFileSync(join(dir, "pkg"), "z\n");
    });
    expect(res.applied, res.reason).toBe(true);
    expect(read("mod/index.ts")).toBe("y\n");
    expect(read("pkg")).toBe("z\n");
  });

  it("refuses to replace a directory that holds files the agent never saw", async () => {
    seed({ ".gitignore": "*.log\n", "pkg/index.ts": "x\n" });
    write("pkg/debug.log", "mine\n");
    const res = await isolate((dir) => {
      rmSync(join(dir, "pkg"), { recursive: true });
      writeFileSync(join(dir, "pkg"), "z\n");
    });
    expect(res.applied).toBe(false);
    expect(read("pkg/debug.log")).toBe("mine\n");
    expect(read("pkg/index.ts")).toBe("x\n");
    expectNoResidue();
  });

  it("isolates a checkout with an edited submodule and leaves the submodule alone", async () => {
    seed({ "app.ts": "x\n" });
    git("init", "-q", "sub");
    write("sub/lib.ts", "lib\n");
    git("-C", "sub", "add", ".");
    git("-C", "sub", "commit", "-qm", "one");
    git("-c", "advice.addEmbeddedRepo=false", "add", "sub");
    git("commit", "-qm", "add submodule");
    git("-C", "sub", "commit", "-q", "--allow-empty", "-m", "two");
    write("sub/lib.ts", "edited\n");
    const res = await isolate((dir) => writeFileSync(join(dir, "app.ts"), "fixed\n"));
    expect(res.applied, res.reason).toBe(true);
    expect(read("sub/lib.ts")).toBe("edited\n");
    expectNoResidue();
  });

  it("handles CRLF checkouts and leaves bytes untouched when Git normalizes line endings", async () => {
    git("config", "core.autocrlf", "true");
    seed({ ".gitattributes": "*.txt text eol=crlf\n", "a.txt": "1\r\n2\r\n" });
    const res = await isolate((dir) => {
      expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("1\r\n2\r\n");
      writeFileSync(join(dir, "a.txt"), "1\r\nfixed\r\n");
    });
    expect(res.applied, res.reason).toBe(true);
    expect(read("a.txt")).toBe("1\r\nfixed\r\n");
  });

  it("accepts intent-to-add files and names that contain newlines", async () => {
    seed({ "app.ts": "x\n" });
    write("draft.ts", "draft\n");
    git("add", "-N", "draft.ts");
    write("name with\nnewline.ts", "n\n");
    git("add", "name with\nnewline.ts");
    const res = await isolate((dir) => {
      expect(readFileSync(join(dir, "draft.ts"), "utf8")).toBe("draft\n");
      writeFileSync(join(dir, "draft.ts"), "finished\n");
      writeFileSync(join(dir, "name with\nnewline.ts"), "m\n");
    });
    expect(res.applied, res.reason).toBe(true);
    expect(read("draft.ts")).toBe("finished\n");
    expect(read("name with\nnewline.ts")).toBe("m\n");
  });

  it("restores every file when one edit cannot land", async () => {
    seed({ "a.ts": "a\n", "locked/z.ts": "z\n" });
    chmodSync(join(cwd, "locked"), 0o500);
    try {
      const res = await isolate((dir) => {
        writeFileSync(join(dir, "a.ts"), "A\n");
        writeFileSync(join(dir, "locked/z.ts"), "Z\n");
      });
      expect(res.applied).toBe(false);
    } finally {
      chmodSync(join(cwd, "locked"), 0o700);
    }
    expect(read("a.ts")).toBe("a\n");
    expect(read("locked/z.ts")).toBe("z\n");
    expectNoResidue();
  });
});
