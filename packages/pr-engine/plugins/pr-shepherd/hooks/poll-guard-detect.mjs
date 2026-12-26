// Detects shell commands that wait on GitHub PR state on their own instead of
// running one `pulse engine … --until-terminal`. Host-independent: the Claude Code
// and Codex adapters pass the command text and a script reader.
//
// Only waits on a pull request are flagged. A workflow run (`gh run …`) may belong
// to no PR, such as a `workflow_dispatch` run, so a run wait counts only when a PR
// command (`gh pr …` or `pulse engine`) follows it in the same command.
// Words inside quotes, comments and heredocs are data, not commands. Anything the
// scanner cannot classify passes: the guard prefers a miss to a false positive.

import {
  argText,
  curlArgs,
  engineArgIndex,
  isEngineTick,
  usesLoopVar,
} from "./poll-guard-args.mjs";
import { leadingQuoted, simpleCommands } from "./poll-guard-shell.mjs";

const PR_SUBCOMMANDS = new Set(["view", "checks", "status", "list"]);
const PR_API = /pulls|pullRequest/;
const SHELLS = new Set(["bash", "sh", "zsh"]);
// A sleep this long right before a single PR read is a wait, not a settle.
const MIN_WAIT_SECONDS = 60;

const WATCHER =
  "a blocking CI watcher (`gh pr checks --watch`, or `gh run watch` beside a PR command)";
const LOOP =
  "a polling loop around a PR read (`gh pr`, `gh api` or `curl` on pull requests, `pulse engine`, or `gh run` beside a PR command, repeated with `sleep` or `watch`)";
const WAIT = `a wait of ${MIN_WAIT_SECONDS} seconds or more before a PR read`;

export const LEVELS = ["disabled", "advisory", "fail"];

/**
 * Returns a short description of the polling found in `command`, or null.
 * `readScript(path)` returns a script's text or null; it is called only for
 * scripts the command runs, and their contents are checked one level deep.
 */
export function detectPoller(command, readScript = () => null) {
  if (typeof command !== "string" || command.length === 0) return null;
  const commands = simpleCommands(command);
  const own = detectIn(commands, true);
  if (own) return own;
  for (const path of scriptPaths(commands)) {
    const text = readScript(path);
    if (typeof text !== "string") continue;
    const found = detectIn(simpleCommands(text), true);
    if (found) return `the script \`${path}\` contains ${found}`;
  }
  return null;
}

function detectIn(commands, nested) {
  const sleeps = [];
  const reads = [];
  const runReads = [];
  let lastPr = -1;
  for (const [index, cmd] of commands.entries()) {
    const words = cmd.words.map((w) => w.word);
    const inner = nested ? quotedCommand(cmd, words) : null;
    if (inner !== null) {
      const innerCommands = simpleCommands(inner);
      const found = detectIn(innerCommands, false);
      if (found) return found;
      // The shell's own loop or `watch` repeats the inner read.
      if (innerCommands.some((c) => isPrRead(c))) {
        if (cmd.watched) return LOOP;
        reads.push({ index, cmd });
      }
    }
    if (words[0] === "sleep") sleeps.push({ index, cmd, seconds: seconds(words.slice(1)) });
    else if (isWatcher(words)) return WATCHER;
    else if (isPrRead(cmd)) {
      if (cmd.watched) return LOOP;
      reads.push({ index, cmd });
    } else if (isRunRead(words)) runReads.push({ index, cmd });
    if (engineArgIndex(words) >= 0 || (words[0] === "gh" && words[1] === "pr")) lastPr = index;
  }
  // A workflow run may belong to no PR. A wait on a run followed by the PR engine or a
  // `gh pr` command is a wait on that PR's CI; one after a merge (a publish run) is not.
  const prRuns = runReads.filter((r) => r.index < lastPr);
  if (prRuns.some((r) => r.cmd.words[2].word === "watch")) return WATCHER;
  reads.push(...prRuns);
  for (const read of reads) {
    // A loop polls when it sleeps and re-reads a state that does not depend on its variable.
    const loops = new Set(
      read.cmd.loops.filter((l) => !l.vars.some((v) => usesLoopVar(read.cmd, v))).map((l) => l.id),
    );
    if (sleeps.some((s) => s.cmd.loops.some((l) => loops.has(l.id)))) return LOOP;
    // A long sleep whose very next command is the PR read, outside any loop.
    const waited = sleeps.some(
      (s) =>
        s.index === read.index - 1 && s.cmd.loops.length === 0 && s.seconds >= MIN_WAIT_SECONDS,
    );
    if (waited) return WAIT;
  }
  return null;
}

/** `-c`, or combined shell options that include it, such as `-lc` or `-ec`. */
const isCommandFlag = (word) => /^-[a-z]*c[a-z]*$/i.test(word);

const isRunRead = (words) =>
  words[0] === "gh" && words[1] === "run" && ["view", "list", "watch"].includes(words[2]);

const isWatcher = (words) =>
  words[0] === "gh" &&
  words[1] === "pr" &&
  words[2] === "checks" &&
  words.some((w) => w === "--watch" || w === "-w");

/** The command string run by `bash -c '…'` (or `sh`, `zsh`) or `watch '…'`, or null. */
function quotedCommand(cmd, words) {
  let at = -1;
  if (cmd.watched) at = cmd.words[0].at;
  else if (SHELLS.has(words[0]) && words.some(isCommandFlag)) {
    at = cmd.words[words.findIndex(isCommandFlag) + 1]?.at ?? -1;
  }
  return at === -1 ? null : leadingQuoted(cmd.text.slice(at - cmd.words[0].at));
}

function isPrRead(cmd) {
  const words = cmd.words.map((w) => w.word);
  const [first, second, third] = words;
  if (first === "gh" && second === "pr") return PR_SUBCOMMANDS.has(third);
  if (first === "gh" && second === "api") return PR_API.test(argText(cmd));
  // Quoting does not change an argument's value: `pulse engine "42"` is `pulse engine 42`.
  const index = engineArgIndex(words);
  if (index >= 0) {
    return isEngineTick(cmd.words.slice(index).map((w) => w.raw.replace(/^(["'])(.*)\1$/, "$2")));
  }
  const args = curlArgs(cmd);
  return first === "curl" && /api\.github\.com/.test(args) && PR_API.test(args);
}

/** Total seconds of `sleep` arguments such as `90`, `2m` or `1h`; NaN unless literal. */
function seconds(args) {
  const unit = { s: 1, m: 60, h: 3600, d: 86400 };
  return args.reduce((sum, arg) => {
    const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(arg);
    return m ? sum + Number(m[1]) * unit[m[2] || "s"] : Number.NaN;
  }, 0);
}

/** Scripts a command runs: `bash path`, `sh -e path`, or a `.sh` path in command position. */
function scriptPaths(commands) {
  const paths = [];
  for (const { words } of commands) {
    const [first, ...rest] = words;
    if (SHELLS.has(first.word)) {
      if (rest.some((w) => isCommandFlag(w.word))) continue;
      const path = rest.find((w) => !w.word.startsWith("-"));
      if (path) paths.push(path.raw);
    } else if (first.raw.endsWith(".sh")) paths.push(first.raw);
  }
  return paths;
}

/** Expands `~`, `$VAR` and `${VAR}` in a script path from `env`. */
export function expandPath(path, env) {
  return path
    .replace(/^~(?=\/|$)/, env.HOME ?? "~")
    .replace(/^(["'])(.*)\1$/, "$2")
    .replace(/\$\{(\w+)\}|\$(\w+)/g, (all, a, b) => env[a ?? b] ?? all);
}

export function guardMessage(found) {
  return [
    `Pulse Agent detected a custom PR poller (${found}).`,
    "Each pass consumes GitHub quota and can miss check failures or merge queue removals.",
    "For observation only, use `pulse pr OWNER/REPO NUMBER --wait 900` within your time budget.",
    "For authorized automation in a trusted checkout, run one `pulse engine <all PRs>`. It can change PR state.",
    "If a background command's exit wakes you, add `--until-terminal` and run it in the background.",
    "Otherwise run it in the foreground without that flag. Leave at least 30s between Pulse's `--timeout` and the tool timeout.",
  ].join(" ");
}

/** Reads the level from `PR_SHEPHERD_POLL_GUARD`; returns { level } or { error }. */
export function readLevel(env) {
  const raw = env.PR_SHEPHERD_POLL_GUARD;
  if (raw === undefined || raw === "") return { level: "advisory" };
  if (LEVELS.includes(raw)) return { level: raw };
  return {
    error: `pulse engine: PR_SHEPHERD_POLL_GUARD must be one of ${LEVELS.join(", ")}; got "${raw}". The poll guard did not run.`,
  };
}
