import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

import { CHARM_PATH } from "./ota";

/**
 * The hub address a charm is given at pairing when it should work from anywhere: this Mac's
 * Tailscale Funnel name, while Funnel serves both the boot check and the socket (`npm run funnel`).
 * Read from Tailscale each time, so a Funnel turned off is never handed out. Null otherwise: the
 * Mac app then uses the Mac's address on the home network, and on Vercel the deployment's own.
 */
export const OTA_PATH = "/bot/v1/charm/ota";
const APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

interface FunnelStatus {
  readonly Web?: Record<string, { readonly Handlers?: Record<string, unknown> }>;
  readonly AllowFunnel?: Record<string, boolean>;
}

/** From `tailscale funnel status --json`: the public boot-check address, when both paths are public on 443. */
export function funnelAddress(status: unknown): string | null {
  const parsed = (typeof status === "object" && status !== null ? status : {}) as FunnelStatus;
  for (const [hostPort, site] of Object.entries(parsed.Web ?? {})) {
    const [host, port] = hostPort.split(":");
    if (host === undefined || !host.endsWith(".ts.net") || port !== "443" || parsed.AllowFunnel?.[hostPort] !== true) continue;
    const handlers = site.Handlers ?? {};
    if (OTA_PATH in handlers && CHARM_PATH in handlers) return `https://${host}${OTA_PATH}`;
  }
  return null;
}

const run = promisify(execFile);

/** This hub's address for a charm anywhere, or null; never throws (no Tailscale is the usual case). */
export async function charmAddress(env: Readonly<Record<string, string | undefined>> = process.env): Promise<string | null> {
  if (env.VERCEL === "1") return null;
  try {
    const { stdout } = await run(existsSync(APP_CLI) ? APP_CLI : "tailscale", ["funnel", "status", "--json"], { timeout: 3_000 });
    return funnelAddress(JSON.parse(stdout));
  } catch {
    return null;
  }
}
