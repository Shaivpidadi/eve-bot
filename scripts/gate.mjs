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
