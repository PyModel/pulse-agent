import { execFileSync } from "node:child_process";
import { cpSync, rmSync } from "node:fs";

rmSync("bin", { recursive: true, force: true });
execFileSync("tsc", ["-p", "tsconfig.build.json"], { stdio: "inherit" });
cpSync("src/github/gql", "bin/github/gql", { recursive: true });
