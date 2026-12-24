import { resolve } from "node:path";
import { z } from "zod/v3";
import { capture, gateScript } from "./process.js";
import type { Gate, Target } from "./types.js";

// Validate and decide on the same bytes. Never let a file replacement change
// the repository, approval set or SHA between inspection and evaluation.
const evaluate = `
import json,runpy,sys
gate=runpy.run_path(sys.argv[1])
with open(sys.argv[2],encoding="utf8") as f:
    data=json.load(f)
verdict=gate["decide"](data)
if data.get("repo")!=sys.argv[3] or data["pr"]!=int(sys.argv[4]) or data["head_sha"]!=sys.argv[5]:
    sys.exit("gate target mismatch")
if any(a.get("via")=="session" or a["sha"]!=data["head_sha"] for a in data["approvals"]):
    sys.exit("unverified or stale approval")
if verdict["waived"]:
    sys.exit("waived signal")
state=gate["_pr_state"](".",data["pr"])
if state.get("isDraft") is not False:
    sys.exit("draft or missing draft evidence")
print(json.dumps(gate["verify_pr"](data,verdict,state)))
`;
const schema = z
  .object({
    pr: z.number().int(),
    head_sha: z.string().regex(/^[a-f0-9]{40}$/),
    verdict: z.enum(["0_HUMAN", "1_HUMAN", "2_HUMAN"]),
    verified_pr: z.literal(true),
    may_land: z.boolean(),
    blocked_by: z.array(z.string()),
    inline_reads: z.array(z.string()),
    waived: z.array(z.string()).length(0),
    session_approvals: z.array(z.string()).length(0),
  })
  .passthrough();

export async function checkGate(
  target: Target,
  head: string,
  path: string,
  signal: AbortSignal,
): Promise<Gate> {
  const output = await capture(
    "python3",
    ["-I", "-B", "-c", evaluate, gateScript, resolve(path), target.repo, String(target.pr), head],
    signal,
    {
      ...process.env,
      GH_REPO: `github.com/${target.repo}`,
      GH_HOST: "github.com",
      GH_PROMPT_DISABLED: "1",
    },
  );
  const verdict = schema.parse(JSON.parse(output));
  if (
    verdict.head_sha !== head ||
    verdict.pr !== target.pr ||
    verdict.may_land !== (verdict.blocked_by.length === 0)
  )
    throw new Error("Inconsistent policy verdict");
  return verdict;
}
