// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
// Runs the built CLI from a global npm layout. A stand-in npm serves the releases.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PACKAGE, compareVersions } from "../src/install.js";
import { RELEASE_SIGNER, checkSignatures, pickRelease } from "../src/update.js";

const DAY = 86_400_000;
const BUILT = JSON.parse(readFileSync("package.json", "utf8")).version as string;
// `verdictMcp` is a real npm report for another PyModel package. `pulseCertificate` is self-signed
// and names Pulse's release workflow. npm checks certificate chains, so the stand-in need not.
const { verdictMcp: REPORT, pulseCertificate } = JSON.parse(
  readFileSync("tests/fixtures/npm-signatures.json", "utf8"),
);
const VERDICT_SIGNER = RELEASE_SIGNER.replace("pulse-agent", "verdict-mcp");
const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString();

/** A copy of this build that reports another version. */
function writePackage(root: string, version: string): void {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(dirname(root), { recursive: true });
  cpSync("dist", join(root, "dist"), { recursive: true });
  for (const name of readdirSync(join(root, "dist")).filter((file) => file.endsWith(".js"))) {
    const path = join(root, "dist", name);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(`"${BUILT}"`, `"${version}"`));
  }
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ ...pkg, version }));
  symlinkSync(resolve("node_modules"), join(root, "node_modules"));
  symlinkSync(resolve("packages"), join(root, "packages"));
}

// `releases/<version>` holds what `npm install` would unpack. `npm.json` sets the answers.
const NPM = `#!${process.execPath}
const { appendFileSync, cpSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const base = join(__dirname, "..");
const args = process.argv.slice(2);
appendFileSync(join(base, "npm.log"), JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
const answers = JSON.parse(readFileSync(join(base, "npm.json"), "utf8"));
if (answers.fail === args[0]) {
  console.error("npm error network request failed");
  process.exit(1);
}
if (args[0] === "--version") console.log(answers.npm);
if (args[0] === "view" && args[2] === "time") console.log(JSON.stringify(answers.registry));
if (args[0] === "view" && args[2] === "deprecated" && answers.deprecated)
  console.log(JSON.stringify(answers.deprecated));
if (args[0] === "install") {
  const version = args[1].slice(args[1].lastIndexOf("@") + 1);
  cpSync(join(base, "releases", version), "node_modules/${PACKAGE}", {
    recursive: true,
    verbatimSymlinks: true,
  });
}
if (args[0] === "audit") console.log(JSON.stringify(answers.audit));
`;

describe("a global npm install", () => {
  let base: string;
  let root: string;
  let answers: Record<string, unknown>;

  const setAnswers = (change: Record<string, unknown>) => {
    answers = { ...answers, ...change };
    writeFileSync(join(base, "npm.json"), JSON.stringify(answers));
  };
  const signedAs = (version: string, rawBytes = pulseCertificate) => {
    const bundle = { verificationMaterial: { certificate: { rawBytes } } };
    const attestationBundles = [{ predicateType: "https://slsa.dev/provenance/v1", bundle }];
    return { invalid: [], missing: [], verified: [{ name: PACKAGE, version, attestationBundles }] };
  };
  const release = (version: string, days: number) => {
    writePackage(join(base, "releases", version), version);
    setAnswers({
      registry: {
        time: { created: daysAgo(90), [version]: daysAgo(days) },
        "dist-tags": { latest: version },
      },
      audit: signedAs(version),
    });
  };
  const pulse = (args: string[], env: NodeJS.ProcessEnv = {}, cwd = base) => {
    const { CI: _ci, npm_lifecycle_event: _event, PULSE_RUN: _run, ...inherited } = process.env;
    return spawnSync(join(base, "prefix/bin/pulse"), args, {
      cwd,
      encoding: "utf8",
      timeout: 20_000,
      env: {
        ...inherited,
        HOME: base,
        XDG_DATA_HOME: join(base, "data"),
        PATH: `${join(base, "bin")}:${process.env.PATH}`,
        ...env,
      },
    });
  };
  const version = (env?: NodeJS.ProcessEnv) => pulse(["--version"], env).stdout.trim();
  const home = () => {
    const data = join(base, "data/pulse-agent");
    return join(data, readdirSync(data)[0] ?? "");
  };
  const npmCalls = () =>
    existsSync(join(base, "npm.log"))
      ? readFileSync(join(base, "npm.log"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  const state = (name: string) => JSON.parse(readFileSync(join(home(), name), "utf8"));
  const versions = () => readdirSync(join(home(), "versions")).sort();
  /** Any command starts the daily check. Wait for the detached update to record its result. */
  const useAndWait = async (env?: NodeJS.ProcessEnv) => {
    pulse(["history"], env);
    const started = state("last-check.json").at;
    await vi.waitFor(() => expect(state("last-check.json").at).not.toBe(started), {
      timeout: 15_000,
      interval: 25,
    });
  };
  const makeCheckDue = () =>
    writeFileSync(join(home(), "last-check.json"), JSON.stringify({ at: daysAgo(2) }));

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "pulse-update-")));
    root = join(base, "prefix/lib/node_modules", PACKAGE);
    writePackage(root, "0.2.0");
    mkdirSync(join(base, "prefix/bin"));
    symlinkSync(join(root, "dist/cli.js"), join(base, "prefix/bin/pulse"));
    mkdirSync(join(base, "bin"));
    writeFileSync(join(base, "bin/npm"), NPM);
    chmodSync(join(base, "bin/npm"), 0o755);
    answers = { npm: "11.21.3" };
    release("0.3.0", 10);
  });

  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("updates in the background and starts the new version next time", async () => {
    expect(version()).toBe("0.2.0");
    expect(npmCalls()).toEqual([]);
    await useAndWait();
    expect(version()).toBe("0.3.0");
    expect(versions()).toEqual(["0.3.0"]);
    // npm's own files stay as they were, for processes that still run them.
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version).toBe("0.2.0");
    const install = npmCalls().find(({ args }) => args[0] === "install");
    const published = (answers.registry as { time: Record<string, string> }).time["0.3.0"];
    expect(install.args).toContain(`--before=${published}`);
    expect(install.args).toContain("--ignore-scripts");
    expect(install.cwd).toContain(join("versions", ".staging-"));
  });

  it("lets the updated version update itself again, and checks once a day", async () => {
    await useAndWait();
    release("0.4.0", 5);
    const calls = npmCalls().length;
    pulse(["history"]);
    pulse(["history"]);
    makeCheckDue();
    expect(npmCalls()).toHaveLength(calls);
    await useAndWait();
    expect(version()).toBe("0.4.0");
    expect(versions()).toEqual(["0.3.0", "0.4.0"]);
  });

  it("removes a version 30 days after its replacement", async () => {
    await useAndWait();
    release("0.4.0", 5);
    makeCheckDue();
    await useAndWait();
    const old = new Date(daysAgo(31));
    utimesSync(join(home(), "versions/0.3.0"), old, old);
    release("0.5.0", 5);
    makeCheckDue();
    await useAndWait();
    expect(versions()).toEqual(["0.4.0", "0.5.0"]);
  });

  it("waits three days, unless the user runs pulse update", async () => {
    release("0.3.0", 2);
    await useAndWait();
    expect(version()).toBe("0.2.0");
    expect(state("last-check.json").error).toBeUndefined();
    const result = pulse(["update"]);
    expect(result.stdout).toContain("Updated Pulse from 0.2.0 to 0.3.0");
    expect(version()).toBe("0.3.0");
    expect(pulse(["update"]).stdout).toBe("Pulse 0.3.0 is up to date.\n");
  });

  it("skips a deprecated release", () => {
    setAnswers({ deprecated: "Broken, use 0.4.0" });
    expect(pulse(["update"]).stdout).toBe("Pulse 0.2.0 is up to date.\n");
    expect(version()).toBe("0.2.0");
  });

  it("never runs a background check in CI, in scripts, in its own jobs or when turned off", () => {
    for (const env of [
      { CI: "true" },
      { npm_lifecycle_event: "test" },
      { PULSE_RUN: "1" },
      { PULSE_AUTO_UPDATE: "0" },
    ]) {
      pulse(["history"], env);
      expect(existsSync(join(base, "data"))).toBe(false);
    }
    expect(pulse(["update", "--auto", "off"]).stdout).toBe("Automatic updates are off.\n");
    pulse(["history"]);
    expect(existsSync(join(home(), "last-check.json"))).toBe(false);
    expect(pulse(["doctor"]).stdout).toContain("0.2.0, automatic updates off");
    expect(pulse(["update", "--auto", "on"]).stdout).toBe("Automatic updates are on.\n");
    expect(pulse(["update", "--auto", "on"], { PULSE_AUTO_UPDATE: "0" }).stdout).toContain(
      "still off because PULSE_AUTO_UPDATE is set",
    );
    expect(pulse(["update", "--auto", "maybe"]).status).toBe(2);
  });

  it.each([
    ["npm fails", { fail: "view" }, "npm view @pymodel/pulse-agent failed: npm error network"],
    ["npm is too old", { npm: "11.11.0" }, "npm 11.11.0 cannot verify updates"],
    ["npm reports a bad signature", { audit: { invalid: [{ name: "zod" }], missing: [] } }, "zod"],
    ["nothing is signed", { audit: { invalid: [], missing: [], verified: [] } }, "is not signed"],
  ])(
    "keeps the current version when %s",
    (_name, change, message) => {
      setAnswers(change);
      const result = pulse(["update"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(version()).toBe("0.2.0");
      expect(versions()).toEqual([]);
      const doctor = pulse(["doctor"]).stdout;
      expect(doctor).toContain("WARN  Updates");
      expect(doctor).toContain(message);
    },
    30_000,
  );

  it("refuses a release that another repository signed", () => {
    const other = REPORT.verified[0].attestationBundles[1].bundle.verificationMaterial.certificate;
    setAnswers({ audit: signedAs("0.3.0", other.rawBytes) });
    expect(pulse(["update"]).stderr).toContain("is not signed by its release workflow");
    expect(version()).toBe("0.2.0");
  });

  it("refuses a release that does not start", () => {
    writeFileSync(join(base, "releases/0.3.0/dist/cli.js"), "throw new Error('broken');\n");
    expect(pulse(["update"]).stderr).toContain("0.3.0 does not start on this computer");
    expect(version()).toBe("0.2.0");
    expect(versions()).toEqual([]);
  });

  it("keeps a running MCP server working through an update", async () => {
    const transport = new StdioClientTransport({
      command: join(base, "prefix/bin/pulse"),
      args: ["mcp"],
      cwd: base,
      env: { PATH: process.env.PATH ?? "", HOME: base, XDG_DATA_HOME: join(base, "data"), CI: "1" },
    });
    const client = new Client({ name: "update-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      expect(client.getServerVersion()?.version).toBe("0.2.0");
      expect(pulse(["update"]).status).toBe(0);
      const result = await client.callTool({ name: "pulse_doctor", arguments: { repo: base } });
      expect(JSON.stringify(result.content)).toContain("Runtime");
    } finally {
      await client.close();
    }
    expect(version()).toBe("0.3.0");
  });

  it("returns to npm's copy after a reinstall, a missing update or unsafe permissions", () => {
    pulse(["update"]);
    expect(version()).toBe("0.3.0");
    chmodSync(home(), 0o777);
    expect(version()).toBe("0.2.0");
    chmodSync(home(), 0o700);
    expect(version()).toBe("0.3.0");
    renameSync(join(home(), "versions/0.3.0"), join(home(), "moved"));
    expect(version()).toBe("0.2.0");
    renameSync(join(home(), "moved"), join(home(), "versions/0.3.0"));
    writeFileSync(join(home(), "active.json"), "{");
    expect(version()).toBe("0.2.0");
    pulse(["update"]);
    expect(version()).toBe("0.3.0");
    writePackage(root, "0.2.0");
    expect(version()).toBe("0.2.0");
  });

  it("gives MCP clients the npm path, which outlives each update", () => {
    pulse(["update"]);
    const config = JSON.parse(pulse(["integrate", "--format", "mcp"]).stdout);
    expect(config.mcpServers.pulse.args[0]).toBe(join(root, "dist/cli.js"));
  });

  it("runs normally when its data directory cannot be written", () => {
    writeFileSync(join(base, "data"), "");
    const result = pulse(["history"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("leaves project dependencies and npx to their own version", () => {
    for (const directory of ["project", ".npm/_npx/abc", "lib"]) {
      const local = join(base, directory, "node_modules", PACKAGE);
      writePackage(local, "0.2.0");
      const run = (args: string[]) =>
        spawnSync(process.execPath, [join(local, "dist/cli.js"), ...args], {
          cwd: base,
          encoding: "utf8",
          env: { PATH: process.env.PATH, HOME: base, XDG_DATA_HOME: join(base, "data") },
        });
      expect(run(["history"]).status).toBe(0);
      const result = run(["update"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Only a global npm install can update itself");
      expect(existsSync(join(base, "data"))).toBe(false);
    }
  });
});

describe("pickRelease", () => {
  const registry = (latest: string, ages: Record<string, number>) => ({
    time: Object.fromEntries(Object.entries(ages).map(([v, days]) => [v, daysAgo(days)])),
    "dist-tags": { latest },
  });

  it.each([
    ["the newest release that is old enough", "0.4.0", { "0.3.0": 5, "0.4.0": 1 }, "0.3.0"],
    ["versions by number, not by text", "0.10.0", { "0.9.0": 9, "0.10.0": 8 }, "0.10.0"],
    ["nothing above the latest tag", "0.2.0", { "0.2.0": 9, "0.3.0": 8 }, undefined],
    ["no prerelease", "0.2.0", { "0.0.0-stage": 9, "0.3.0-beta.1": 9 }, undefined],
    ["no downgrade", "0.1.0", { "0.1.0": 30 }, undefined],
  ])("picks %s", (_name, latest, ages, expected) => {
    expect(pickRelease(registry(latest, ages), "0.2.0", 3 * DAY)?.version).toBe(expected);
  });

  it("rejects an answer without releases", () => {
    expect(() => pickRelease({ error: {} }, "0.2.0", 0)).toThrow("no release information");
  });

  it("orders versions", () => {
    expect(["0.10.0", "0.2.0", "1.0.0", "0.2.10"].sort(compareVersions)).toEqual([
      "0.2.0",
      "0.2.10",
      "0.10.0",
      "1.0.0",
    ]);
  });
});

describe("checkSignatures", () => {
  // A real npm report for a package that the same organization publishes from another repository.
  const report = {
    ...REPORT,
    verified: [{ ...REPORT.verified[0], name: PACKAGE, version: "0.3.0" }],
  };

  it("accepts only the expected release workflow", () => {
    expect(() => checkSignatures(report, "0.3.0", VERDICT_SIGNER)).not.toThrow();
    expect(() => checkSignatures(report, "0.3.0")).toThrow("not signed by its release workflow");
    const branch = VERDICT_SIGNER.replace("heads/main", "heads/other");
    expect(() => checkSignatures(report, "0.3.0", branch)).toThrow("not signed");
  });

  it("rejects another version, a missing signature and a bad dependency", () => {
    expect(() => checkSignatures(report, "0.4.0", VERDICT_SIGNER)).toThrow("not signed");
    const unsigned = { invalid: [], missing: [], verified: [] };
    expect(() => checkSignatures(unsigned, "0.3.0", VERDICT_SIGNER)).toThrow("not signed");
    for (const field of ["invalid", "missing"]) {
      const bad = { ...report, [field]: [{ name: "zod" }] };
      expect(() => checkSignatures(bad, "0.3.0", VERDICT_SIGNER)).toThrow("npm signature: zod");
    }
    expect(() => checkSignatures({ error: {} }, "0.3.0")).toThrow("no signature report");
  });
});
