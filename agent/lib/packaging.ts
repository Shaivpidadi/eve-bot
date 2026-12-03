import { enginesOn } from "./engines";

/**
 * Packages the agent's build keeps as ordinary runtime dependencies rather
 * than bundling:
 *
 * - durable-harness, for Bots on Claude Code or Codex (lib/engines), only with
 *   BOT_ENGINES on at build; off (the default) the service is built without it.
 * - PGlite, the Postgres store's in-process database (lib/store/sql.ts), off
 *   Vercel: it loads its WASM and data files from beside its own module, which
 *   a bundle does not carry. Vercel never runs PGlite (no lasting disk), so its
 *   build does not ship the 26 MB package.
 * - opusscript, which encodes Opus for a speech server that cannot
 *   (lib/speech/opus.ts). It finds its WASM by a path the trace cannot
 *   follow: the plain name keeps it out of the bundle, and `*` ships the
 *   whole package beside it.
 */
export function externalDependencies(env: Readonly<Record<string, string | undefined>> = process.env, engines = enginesOn()): string[] {
  return [...(engines ? ["durable-harness"] : []), ...(env.VERCEL === "1" ? [] : ["@electric-sql/pglite"]), "opusscript", "opusscript*"];
}
