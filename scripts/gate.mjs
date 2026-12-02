#!/usr/bin/env node
/**
 * `npm run gate`: the commit gate from docs/plan/e2e-plan.md §0.3, in one
 * command. It refuses a staged change of 200 or more lines (the lockfile is
 * not counted, but named), then runs the unit suite and the type check.
 *
 *   npm run gate              # size, tests, types
 *   npm run gate -- --build   # and the full build
 */
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const LIMIT = 200;
const UNCOUNTED = new Set(["package-lock.json"]);

/**
 * Sums `git diff --numstat` output. Binary files (`-\t-\tpath`) count as one
 * line each; files in UNCOUNTED are reported but not summed.
 */
export function countLines(numstat) {
  let lines = 0;
  const skipped = [];
  const files = [];
  for (const row of numstat.split("\n")) {
    if (row.trim() === "") continue;
    const [added, removed, ...rest] = row.split("\t");
    const path = rest.join("\t");
    if (UNCOUNTED.has(path)) {
      skipped.push(path);
      continue;
    }
    files.push(path);
    lines += added === "-" ? 1 : Number(added) + Number(removed);
  }
  return { lines, files, skipped };
}

/** A sentence when the change is too large, or null. */
export function sizeProblem({ lines }, limit = LIMIT) {
  return lines < limit ? null : `${lines} changed lines staged; a commit must stay under ${limit}. Split it along a seam that stays green.`;
}

/**
 * The steps after the size check, in order; `--build` adds the build.
 * @param {readonly string[]} argv
 * @returns {{ name: string, command: string, args: string[], env?: Record<string, string> }[]}
 */
export function steps(argv) {
  /** @type {{ name: string, command: string, args: string[], env?: Record<string, string> }[]} */
  const list = [
    { name: "tests", command: "npm", args: ["test"] },
    { name: "types", command: "npm", args: ["run", "typecheck"] },
  ];
  if (argv.includes("--build")) list.push({ name: "build", command: "npm", args: ["run", "build"], env: { BOT_SKIP_SANDBOX_PREWARM: "1" } });
  return list;
}

function main(argv) {
  const count = countLines(execFileSync("git", ["diff", "--cached", "--numstat"], { encoding: "utf8" }));
  const skipped = count.skipped.length > 0 ? ` (not counted: ${count.skipped.join(", ")})` : "";
  console.log(`gate: ${count.lines} staged lines in ${count.files.length} files${skipped}`);
  const problem = sizeProblem(count);
  if (problem !== null) {
    console.error(`gate: ${problem}`);
    return 1;
  }
  for (const step of steps(argv)) {
    console.log(`gate: ${step.name}…`);
    const run = spawnSync(step.command, step.args, { stdio: "inherit", env: { ...process.env, ...step.env } });
    if (run.status !== 0) {
      console.error(`gate: ${step.name} failed.`);
      return run.status ?? 1;
    }
  }
  console.log("gate: all green.");
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));
