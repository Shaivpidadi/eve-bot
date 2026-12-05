/**
 * eve's companion on a Mac (docs/mac.md, plan M2): it lets the Bots act on
 * this Mac, but only as its allowlist file says.
 *
 *   npm run companion -- pair http://127.0.0.1:3000 <client id>   (the secret is read from stdin into the Keychain)
 *   npm run companion                                              (runs: hello, then polls)
 *   npm run companion -- install                                   (starts it at login and keeps it running)
 *
 * It signs in as an API client with only the `hands:mac` scope, keeps the
 * secret in the login Keychain, and trades it for a token that lasts minutes.
 * It polls the hub for calls (no port is opened on the Mac), checks each
 * against the allowlist file, runs it, and posts the result. Stop it with
 * Ctrl-C; revoking its client in the console disconnects it.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

import { parseAllowlist, type Allowlist } from "../agent/lib/mac/allowlist";
import { Refused, runCall } from "./executors";

const VERSION = "0.1.0";
const SERVICE = "eve-bot-companion";
const home = join(homedir(), "Library", "Application Support", "eve-bot");
const configPath = join(home, "companion.json");
/** Owned by root, so the account the companion runs as cannot widen it (plan M2.3). */
const SYSTEM_ALLOWLIST = "/Library/Application Support/eve-bot/allowlist.json";
const USER_ALLOWLIST = join(home, "allowlist.json");

const log = (line: string) => console.log(`[companion] ${new Date().toISOString().slice(11, 19)} ${line}`);

/** The allowlist file, and whether it is protected from the account running this. */
export function loadAllowlist(): { list: Allowlist; path: string; protected: boolean } {
  for (const path of [SYSTEM_ALLOWLIST, USER_ALLOWLIST]) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const list = parseAllowlist(JSON.parse(raw));
    if (list === null) throw new Error(`${path} is not an allowlist (docs/mac.md shows one).`);
    const stat = statSync(path);
    return { list, path, protected: stat.uid === 0 && (stat.mode & 0o022) === 0 };
  }
  throw new Error(`No allowlist: write ${SYSTEM_ALLOWLIST} (owned by root) or, for a trial, ${USER_ALLOWLIST}. docs/mac.md shows one.`);
}

function pair(hub: string, clientId: string): void {
  const secret = readFileSync(0, "utf8").trim();
  if (!secret.startsWith("bsk_")) throw new Error("Pipe the client's secret (bsk_…) in on stdin.");
  execFileSync("/usr/bin/security", ["add-generic-password", "-U", "-s", SERVICE, "-a", clientId, "-w", secret]);
  mkdirSync(home, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ hub: hub.replace(/\/+$/, ""), clientId, name: hostname().split(".")[0] }, null, 2));
  log(`paired with ${hub} as ${clientId}; the secret is in the Keychain (${SERVICE}).`);
}

async function run(): Promise<void> {
  const config = JSON.parse(readFileSync(configPath, "utf8")) as { hub: string; clientId: string; name: string };
  const secret = execFileSync("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", config.clientId, "-w"], { encoding: "utf8" }).trim();
  let allow = loadAllowlist();
  if (!allow.protected) log(`warning: ${allow.path} is not owned by root, so this account could widen it. For real use, move it to ${SYSTEM_ALLOWLIST}.`);

  let token = { value: "", until: 0 };
  const bearer = async () => {
    if (Date.now() < token.until) return token.value;
    const response = await fetch(`${config.hub}/bot/v1/auth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_id: config.clientId, client_secret: secret }) });
    if (response.status === 401) throw new Error("The hub refused this companion's client: it was revoked. Pair again.");
    if (!response.ok) throw new Error(`token: HTTP ${response.status}`);
    const body = (await response.json()) as { access_token: string; expires_in: number };
    token = { value: body.access_token, until: Date.now() + (body.expires_in - 30) * 1000 };
    return token.value;
  };
  const hub = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${config.hub}${path}`, { ...init, headers: { authorization: `Bearer ${await bearer()}`, "content-type": "application/json" } });
    if (response.status === 401) token.until = 0;
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response.json() as Promise<Record<string, unknown>>;
  };
  const hello = () => hub("/bot/v1/hands/mac/hello", { method: "POST", body: JSON.stringify({ name: config.name, version: VERSION, allowlist: allow.list }) });

  await hello();
  log(`connected to ${config.hub} as "${config.name}", allowlist ${allow.path}`);
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => ((stopping = true), log("stopping")));
  let idle = 0;
  while (!stopping) {
    try {
      const fresh = loadAllowlist();
      if (JSON.stringify(fresh.list) !== JSON.stringify(allow.list)) ((allow = fresh), await hello(), log("allowlist changed; told the hub"));
      const { calls } = (await hub("/bot/v1/hands/mac/poll")) as { calls: { id: string; tool: string; args: Record<string, unknown> }[] };
      for (const call of calls) {
        log(`${call.tool} ${JSON.stringify(call.args).slice(0, 160)}`);
        let body: { ok: boolean; result?: unknown; error?: string };
        try {
          body = { ok: true, result: await runCall(allow.list, call.tool, call.args) };
        } catch (error) {
          body = { ok: false, error: `${error instanceof Refused ? "Refused by the Mac's allowlist: " : ""}${error instanceof Error ? error.message : String(error)}` };
        }
        log(`  → ${body.ok ? "done" : body.error}`);
        await hub(`/bot/v1/hands/mac/calls/${call.id}/result`, { method: "POST", body: JSON.stringify(body) });
      }
      idle = calls.length > 0 ? 0 : idle + 1;
    } catch (error) {
      log(`poll failed: ${error instanceof Error ? error.message : String(error)}`);
      // Revoked: stop for good (exit 0, so launchd does not start it again). Anything else is retried.
      if (error instanceof Error && error.message.includes("revoked")) process.exit(0);
      idle = 10;
    }
    // Quick while there is work, then every 2 to 5 s, with jitter so many Macs never poll in step.
    const pause = idle === 0 ? 300 : Math.min(2_000 + idle * 200, 5_000);
    await new Promise((resolve) => setTimeout(resolve, pause * (0.8 + Math.random() * 0.4)));
  }
}

/** A LaunchAgent that starts it at login and keeps it running: the Mac stays reachable, as a cloud computer is. */
const LABEL = "com.eve-bot.companion";
const plist = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);

async function install(): Promise<void> {
  // One bundled file beside the config: macOS keeps a background job out of ~/Desktop and ~/Documents,
  // where a checkout often lives, and it would wait there forever for a prompt it cannot show.
  const { buildSync } = await import("esbuild");
  const bundle = join(home, "companion.mjs");
  mkdirSync(home, { recursive: true });
  buildSync({ entryPoints: [join(process.cwd(), "companion", "mac-companion.ts")], bundle: true, platform: "node", format: "esm", target: "node20", outfile: bundle, logLevel: "error" });
  const logFile = join(homedir(), "Library", "Logs", "eve-bot-companion.log");
  const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const args = [process.execPath, bundle, "run"].map((arg) => `    <string>${xml(arg)}</string>`).join("\n");
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key><string>${xml(home)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict>
</plist>
`);
  const domain = `gui/${process.getuid?.() ?? 501}`;
  try {
    execFileSync("/bin/launchctl", ["bootout", domain, plist], { stdio: "ignore" });
  } catch {
    // Not loaded yet.
  }
  execFileSync("/bin/launchctl", ["bootstrap", domain, plist]);
  log(`installed: it starts at login and restarts if it stops; log in ${logFile}`);
}

function uninstall(): void {
  try {
    execFileSync("/bin/launchctl", ["bootout", `gui/${process.getuid?.() ?? 501}`, plist], { stdio: "ignore" });
  } catch {
    // Not loaded.
  }
  rmSync(plist, { force: true });
  log("uninstalled: it no longer starts at login.");
}

const [command, ...rest] = process.argv.slice(2);
if (command === "pair") pair(rest[0] ?? "", rest[1] ?? "");
else if (command === "install") install().catch((error: unknown) => (log(error instanceof Error ? error.message : String(error)), process.exit(1)));
else if (command === "uninstall") uninstall();
else if (command === undefined || command === "run") run().catch((error: unknown) => (log(error instanceof Error ? error.message : String(error)), process.exit(1)));
else (console.error("usage: mac-companion.ts [run] | pair <hub url> <client id> (secret on stdin) | install | uninstall"), process.exit(64));
