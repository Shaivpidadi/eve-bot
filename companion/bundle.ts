import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The companion as one ESM file for its LaunchAgent. CommonJS packages inside
 * it (the MCP SDK's stdio transport requires child_process) still find
 * `require`: without the banner the bundle crashes on start.
 */
export async function buildCompanion(entry: string, outfile: string): Promise<void> {
  const { buildSync } = await import("esbuild");
  mkdirSync(dirname(outfile), { recursive: true });
  buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile,
    logLevel: "error",
    banner: { js: 'import { createRequire as __eveRequire } from "node:module"; const require = __eveRequire(import.meta.url);' },
  });
}
