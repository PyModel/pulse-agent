// Argument helpers for the poll guard: what a command passes to the program it runs,
// as opposed to where it sends the output.

/** Index of the first engine argument, or -1 for a different command. Keep existing hook installations effective. */
export function engineArgIndex(words) {
  let i = 0;
  if (words[0] === "npx" || words[0] === "bunx") i = 1;
  if (words[0] === "pnpm" && words[1] === "exec") i = 2;
  if (i) while (words[i]?.startsWith("-")) i++;
  const program = words[i];
  if (!program) return -1;
  if (/(?:^|\/)pr-shepherd$/.test(program) || (i && /^pr-shepherd@\S*$/.test(program)))
    return i + 1;
  if (words[i + 1] !== "engine") return -1;
  if (/(?:^|\/)pulse$/.test(program) || (i && /^pulse-agent(?:@\S+)?$/.test(program))) return i + 2;
  return -1;
}

/** Help short-circuits anywhere. Version flags only do so as the first argument. */
export function engineInfoOnly(args) {
  return (
    args.includes("--help") || args.includes("-h") || args[0] === "--version" || args[0] === "-v"
  );
}

/** Default poll, iterate and stack read status. Ignore built-in waiting and information-only queries. */
export function isEngineTick(words) {
  if (words.includes("--until-terminal") || engineInfoOnly(words)) return false;
  const target = words[0];
  return (
    target === undefined ||
    target === "iterate" ||
    target === "stack" ||
    /^(?:-|\d|https?:|\$)|[#/]/.test(target)
  );
}

/**
 * The command's arguments without redirections, so `> "pulls-$i.json"` neither
 * names a PR endpoint nor uses a loop variable.
 */
export function argText(cmd) {
  const kept = [];
  for (let k = 0; k < cmd.words.length; k++) {
    const raw = cmd.words[k].raw;
    if (/^\d*(?:[<>]|>>|&>)$/.test(raw)) k++;
    else if (!/^\d*(?:[<>]|&>)/.test(raw)) kept.push(raw);
  }
  return kept.join(" ");
}

/**
 * Whether the command's arguments use loop variable `name` as the shell expands
 * it. Single-quoted text, such as a jq program's own `$pr`, is not expanded.
 */
export function usesLoopVar(cmd, name) {
  const text = expandedText(argText(cmd));
  return new RegExp(`\\$(?:${name}\\b|\\{${name}[}:#%/])`).test(text);
}

/** `text` without its single-quoted spans. An apostrophe inside double quotes is literal. */
function expandedText(text) {
  let out = "";
  let dq = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      out += text.slice(i, i + 2);
      i++;
    } else if (c === "'" && !dq) {
      const end = text.indexOf("'", i + 1);
      i = end === -1 ? text.length : end;
    } else {
      if (c === '"') dq = !dq;
      out += c;
    }
  }
  return out;
}

/** The arguments of a `curl` command without its output file (`-o F`, `-oF`, `-sSo F`, `--output F`). */
export const curlArgs = (cmd) =>
  argText(cmd).replace(/(?:^|\s)(?:-[a-zA-Z]*o\s*|--output(?:=|\s+))\S+/g, " ");
