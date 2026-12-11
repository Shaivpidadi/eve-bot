/**
 * npm run funnel [-- off] [--hub-port 3000]: the charm's way to a hub on this Mac from anywhere, through
 * Tailscale Funnel. Only the charm's boot check and its socket are public, on this Mac's own
 * https://<name>.<tailnet>.ts.net: the console and every other route stay on this Mac and its network.
 * Each mount is checked through the public name before the address is given out.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { promisify } from "node:util";

import { OTA_PATH } from "../agent/lib/charm/address";
import { CHARM_LOCAL_PORT, CHARM_PATH } from "../agent/lib/charm/ota";

const run = promisify(execFile);
export { OTA_PATH };
/** Where the Mac app keeps its command line when `tailscale` is not on the PATH. */
const APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

export interface Mount {
  readonly path: string;
  /** Tried in order: whether Funnel keeps the mount's path or drops it, one of these reaches the right route. */
  readonly targets: readonly string[];
  /** What the route answers a caller with no credentials: proof the request got there. */
  readonly expect: number;
}

export function mounts(hubPort: number, charmPort = CHARM_LOCAL_PORT): readonly Mount[] {
  return [
    { path: OTA_PATH, targets: [`http://127.0.0.1:${hubPort}${OTA_PATH}`, `http://127.0.0.1:${hubPort}`], expect: 400 },
    { path: CHARM_PATH, targets: [`http://127.0.0.1:${charmPort}${CHARM_PATH}`, `http://127.0.0.1:${charmPort}`], expect: 401 },
  ];
}

export const funnelOn = (path: string, target: string) => ["funnel", "--bg", "--https=443", `--set-path=${path}`, target];
export const funnelOff = (path: string, target: string) => ["funnel", "--https=443", `--set-path=${path}`, target, "off"];

/** `tailscale status --json`'s own DNS name, without the root's dot; null when it has none (not logged in). */
export function dnsName(status: string): string | null {
  try {
    const name = (JSON.parse(status) as { Self?: { DNSName?: unknown } }).Self?.DNSName;
    return typeof name === "string" && name.endsWith(".ts.net.") ? name.slice(0, -1) : null;
  } catch {
    return null;
  }
}

/** How a public caller with nothing to show fares at this path: the status, or 0 when it never got an answer. */
function probe(base: string, mount: Mount): Promise<number> {
  const socket = mount.path === CHARM_PATH;
  const headers: Record<string, string> = socket
    ? { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" }
    : { "content-length": "0" };
  return new Promise((resolve) => {
    const request = httpsRequest(`${base}${mount.path}`, { method: socket ? "GET" : "POST", headers, timeout: 10_000 }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    // An upgrade that is refused still answers with a status; one that is accepted would be a 101, never the one expected.
    request.on("upgrade", (response, upgraded) => (upgraded.destroy(), resolve(response.statusCode ?? 0)));
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(0));
    request.end();
  });
}

async function main(): Promise<void> {
  const cli = existsSync(APP_CLI) ? APP_CLI : "tailscale";
  const tailscale = (args: readonly string[]) => run(cli, [...args], { timeout: 60_000 });
  const at = process.argv.indexOf("--hub-port");
  const hubPort = at > 0 ? Number(process.argv[at + 1]) : 3000;
  const off = process.argv.includes("off");

  const status = await tailscale(["status", "--json"]).catch(() => null);
  const name = status === null ? null : dnsName(status.stdout);
  if (name === null) throw new Error("Tailscale is not running or not signed in on this Mac. Install it from tailscale.com/download, sign in, then run this again.");
  const base = `https://${name}`;

  for (const mount of mounts(hubPort)) {
    if (off) {
      for (const target of mount.targets) await tailscale(funnelOff(mount.path, target)).catch(() => undefined);
      continue;
    }
    let reached = false;
    for (const target of mount.targets) {
      await tailscale(funnelOn(mount.path, target));
      const got = await probe(base, mount);
      if (got === mount.expect) {
        reached = true;
        break;
      }
      await tailscale(funnelOff(mount.path, target)).catch(() => undefined);
    }
    if (!reached) throw new Error(`${base}${mount.path} does not reach eve-bot. Is the hub running (npm start), and Funnel allowed for this Mac in Tailscale's admin console?`);
  }
  if (off) return console.log("Funnel is off: the charm reaches this hub only on its own network again.");
  console.log(`The charm's hub address, from anywhere: ${base}${OTA_PATH}`);
  console.log("Only the charm's boot check and its socket are public; `npm run funnel -- off` closes them.");
}

if (process.argv[1]?.endsWith("funnel.ts")) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
