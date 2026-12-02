/**
 * Whether the installed packages are the ones package-lock.json pins. A
 * working copy whose node_modules predates the last lockfile (eve 0.82
 * installed, 0.86 locked) fails hundreds of tests with errors that point
 * nowhere near the cause; `tests/deps-lock.test.ts` names it instead.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** @param {string} path */
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/**
 * Every direct dependency whose installed version differs from the lock, or
 * that is missing (optional ones may be missing).
 * @param {string} dir
 * @returns {string[]}
 */
export function staleDependencies(dir) {
  const manifest = readJson(join(dir, "package.json"));
  const lock = readJson(join(dir, "package-lock.json"));
  const optional = new Set(Object.keys(manifest.optionalDependencies ?? {}));
  const names = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {}), ...optional]);
  /** @type {string[]} */
  const stale = [];
  for (const name of names) {
    const locked = lock.packages?.[`node_modules/${name}`]?.version;
    const path = join(dir, "node_modules", name, "package.json");
    if (!existsSync(path)) {
      if (!optional.has(name)) stale.push(`${name}: not installed (lock: ${locked ?? "none"})`);
      continue;
    }
    const installed = readJson(path).version;
    if (locked !== undefined && installed !== locked) stale.push(`${name}: installed ${installed}, lock ${locked}`);
  }
  return stale;
}
