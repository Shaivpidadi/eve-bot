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
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

import { advert, loadAllowlist, type AllowlistState } from "./allowlist-file";
import { MAC_REFUSED } from "../agent/lib/mac/allowlist";
import { BUCKET_NAMES, type Bucket } from "../agent/lib/mac/buckets";
import { startChromeBridge, type ChromeBridge } from "./chrome-bridge";
import { ACCESS_PROBE_MS, probePermissions, runDoctor, type CompanionAccess } from "./doctor";
import { realMachine, Refused, runCall } from "./executors";
import { createMcpHost } from "./mcp-host";

const VERSION = "0.2.0";
const SERVICE = "eve-bot-companion";
const home = join(homedir(), "Library", "Application Support", "eve-bot");
const configPath = join(home, "companion.json");
const chromeTokenPath = join(home, "chrome-token");

function loadOrCreateChromeToken(): string {
  if (existsSync(chromeTokenPath)) {
    const existing = readFileSync(chromeTokenPath, "utf8").trim();
    if (existing.length > 0) return existing;
  }
  mkdirSync(home, { recursive: true });
  const created = randomBytes(32).toString("hex");
  writeFileSync(chromeTokenPath, `${created}\n`, { mode: 0o600 });
  chmodSync(chromeTokenPath, 0o600);
  return created;
}

/** What the menu bar shows (companion/menubar): written after every poll, so a stale file means the companion is not running. */
const statusPath = join(home, "status.json");
interface Status {
  hub: string;
  name: string;
  at: string;
  connected: boolean;
  chrome: boolean;
  node: string;
  access?: CompanionAccess;
  problem: string | null;
  /** `bucket` is how the companion classified it: safe, confirm or destructive (agent/lib/mac/buckets). */
  recent: { at: string; tool: string; what: string; ok: boolean; bucket?: string; why?: string; error?: string }[];
}
function saveStatus(status: Status): void {
  try {
    writeFileSync(`${statusPath}.tmp`, JSON.stringify(status));
    renameSync(`${statusPath}.tmp`, statusPath);
  } catch {
    // The menu bar is a convenience: the companion never stops over it.
  }
}
/** A call in a few words, for the menu: the command, the app and action, the file or page. */
const describeCall = (tool: string, args: Record<string, unknown>) =>
  (Array.isArray(args.argv) ? args.argv.join(" ") : [args.app, args.action, args.path, args.url, args.ref].filter((part) => typeof part === "string").join(" ")).slice(0, 80) || tool;

const log = (line: string) => console.log(`[companion] ${new Date().toISOString().slice(11, 19)} ${line}`);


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
  const report = (state: AllowlistState) => log(state.ok ? (state.open ? `open: no allowlist at ${state.path}, so reads and opening run at once and changes ask on the charm` : `allowlist ${state.path}`) : `refusing everything: ${state.reason}`);
  report(allow);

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
  const hello = () => hub("/bot/v1/hands/mac/hello", { method: "POST", body: JSON.stringify({ name: config.name, version: VERSION, ...advert(allow) }) });
  /** Checks the file again; when what it says has changed, tells the hub. Returns the state just checked. */
  const recheck = async () => {
    const fresh = loadAllowlist();
    if (JSON.stringify(advert(fresh)) !== JSON.stringify(advert(allow))) ((allow = fresh), report(fresh), await hello(), log("allowlist changed; told the hub"));
    return fresh;
  };

  const status: Status = { hub: config.hub, name: config.name, at: "", connected: false, chrome: false, node: process.execPath, problem: null, recent: [] };
  let chromeBridge: ChromeBridge | null = null;
  let accessAt = 0;
  const refreshAccess = async () => {
    if (Date.now() - accessAt < ACCESS_PROBE_MS) return;
    accessAt = Date.now();
    status.access = await probePermissions().catch(() => status.access);
  };
  const mark = (connected: boolean, problem: string | null) =>
    saveStatus(Object.assign(status, { at: new Date().toISOString(), connected, chrome: chromeBridge?.connected() ?? false, node: process.execPath, problem: problem ?? (allow.ok ? null : `Refusing everything: ${allow.reason}`) }));
  await refreshAccess();
  try {
    chromeBridge = await startChromeBridge({ token: loadOrCreateChromeToken(), log });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    log(code === "EADDRINUSE" ? "chrome bridge port is busy; carrying on without Chrome" : `chrome bridge unavailable (${error instanceof Error ? error.message : String(error)}); carrying on without Chrome`);
  }
  const mcpHost = createMcpHost(join(home, "mcp.json"), log);
  const machine = { ...realMachine, ...(chromeBridge ? { chrome: chromeBridge } : {}), mcp: mcpHost };
  await hello();
  log(`connected to ${config.hub} as "${config.name}"`);
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => ((stopping = true), log("stopping")));
  let idle = 0;
  let held = false;
  while (!stopping) {
    try {
      await recheck();
      await refreshAccess();
      // Held open by the hub until there is work (up to 15 s), so a call starts within milliseconds of being made.
      const { calls, held: holds } = (await hub("/bot/v1/hands/mac/poll?wait=15")) as { calls: { id: string; tool: string; args: Record<string, unknown> }[]; held?: boolean };
      held = holds === true;
      for (const call of calls) {
        log(`${call.tool} ${JSON.stringify(call.args).slice(0, 160)}`);
        let body: { ok: boolean; result?: unknown; error?: string };
        let bucket: Bucket | null = null;
        let why = "";
        try {
          // Checked again right before each call, and the call runs against exactly what was just checked.
          const now = await recheck();
          if (!now.ok) throw new Refused(now.reason);
          body = { ok: true, result: await runCall(now.list, call.tool, call.args, machine, (found, how) => ((bucket = found), (why = how.why))) };
        } catch (error) {
          body = { ok: false, error: `${error instanceof Refused ? MAC_REFUSED : ""}${error instanceof Error ? error.message : String(error)}` };
        }
        const kind = bucket === null ? (call.tool === "classify" ? "check" : undefined) : BUCKET_NAMES[bucket];
        log(`  → ${kind ? `[${kind}] ` : ""}${why ? `(${why}) ` : ""}${body.ok ? "done" : body.error}`);
        // The hub's classify questions are not actions: the menu lists only what was done or refused.
        if (call.tool !== "classify") status.recent = [{ at: new Date().toISOString(), tool: call.tool, what: describeCall(call.tool, call.args), ok: body.ok, ...(kind ? { bucket: kind } : {}), ...(why ? { why: why.slice(0, 120) } : {}), ...(body.ok ? {} : { error: body.error }) }, ...status.recent].slice(0, 8);
        await hub(`/bot/v1/hands/mac/calls/${call.id}/result`, { method: "POST", body: JSON.stringify(body) });
      }
      idle = calls.length > 0 ? 0 : idle + 1;
      mark(true, null);
    } catch (error) {
      log(`poll failed: ${error instanceof Error ? error.message : String(error)}`);
      mark(false, `Cannot reach the hub: ${error instanceof Error ? error.message : String(error)}`);
      // Revoked: stop for good (exit 0, so launchd does not start it again). Anything else is retried.
      if (error instanceof Error && error.message.includes("revoked")) process.exit(0);
      idle = 10;
    }
    // A held poll already waited: ask again at once. An older hub answers at once, so then: quick while there
    // is work, then every 2 to 5 s, with jitter so many Macs never poll in step.
    const pause = held && idle < 10 ? 50 : idle === 0 ? 300 : Math.min(2_000 + idle * 200, 5_000);
    await new Promise((resolve) => setTimeout(resolve, pause * (0.8 + Math.random() * 0.4)));
  }
  await chromeBridge?.close();
  await mcpHost.close();
}

/** A LaunchAgent that starts it at login and keeps it running: the Mac stays reachable, as a cloud computer is. */
const LABEL = "com.eve-bot.companion";

const domain = `gui/${process.getuid?.() ?? 501}`;
const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const plistOf = (label: string) => join(homedir(), "Library", "LaunchAgents", `${label}.plist`);

/** Writes a LaunchAgent and (re)loads it: it starts now and at every login. */
function launchAgent(label: string, program: readonly string[], keepAlive: boolean, logFile: string): void {
  const path = plistOf(label);
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(path, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${program.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(home)}</string>
  <key>RunAtLoad</key><true/>
  ${keepAlive ? "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n  <key>ThrottleInterval</key><integer>15</integer>" : "<key>LimitLoadToSessionType</key><string>Aqua</string>"}
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict>
</plist>
`);
  unload(label);
  execFileSync("/bin/launchctl", ["bootstrap", domain, path]);
}

function unload(label: string): void {
  try {
    execFileSync("/bin/launchctl", ["bootout", domain, plistOf(label)], { stdio: "ignore" });
  } catch {
    // Not loaded.
  }
}

/** The menu bar item (companion/menubar): an app bundle of one Swift file, so it needs only the Command Line Tools' swiftc. */
const MENU_LABEL = "com.eve-bot.menubar";
function installMenu(logFile: string): void {
  const app = join(home, "eve Menu.app", "Contents");
  mkdirSync(join(app, "MacOS"), { recursive: true });
  writeFileSync(join(app, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${MENU_LABEL}</string>
  <key>CFBundleName</key><string>eve</string>
  <key>CFBundleExecutable</key><string>eve-menubar</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`);
  try {
    execFileSync("/usr/bin/swiftc", ["-swift-version", "5", "-O", join(process.cwd(), "companion", "menubar", "EveMenuBar.swift"), "-o", join(app, "MacOS", "eve-menubar")], { stdio: "inherit" });
  } catch {
    log("no menu bar item: building it needs the Command Line Tools (xcode-select --install). The companion runs without it.");
    return;
  }
  launchAgent(MENU_LABEL, [join(app, "MacOS", "eve-menubar"), process.cwd()], false, logFile);
  log("the menu bar item shows what eve does on this Mac, and pauses it.");
}

async function install(): Promise<void> {
  // One bundled file beside the config: macOS keeps a background job out of ~/Desktop and ~/Documents,
  // where a checkout often lives, and it would wait there forever for a prompt it cannot show.
  const { buildSync } = await import("esbuild");
  const bundle = join(home, "companion.mjs");
  mkdirSync(home, { recursive: true });
  buildSync({ entryPoints: [join(process.cwd(), "companion", "mac-companion.ts")], bundle: true, platform: "node", format: "esm", target: "node20", outfile: bundle, logLevel: "error" });
  const logFile = join(homedir(), "Library", "Logs", "eve-bot-companion.log");
  launchAgent(LABEL, [process.execPath, bundle, "run"], true, logFile);
  log(`installed: it starts at login and restarts if it stops; log in ${logFile}`);
  installMenu(logFile);
}

function uninstall(): void {
  for (const label of [LABEL, MENU_LABEL]) (unload(label), rmSync(plistOf(label), { force: true }));
  rmSync(join(home, "eve Menu.app"), { recursive: true, force: true });
  log("uninstalled: it no longer starts at login, nor does its menu bar item.");
}

const [command, ...rest] = process.argv.slice(2);
if (command === "pair") pair(rest[0] ?? "", rest[1] ?? "");
else if (command === "install") install().catch((error: unknown) => (log(error instanceof Error ? error.message : String(error)), process.exit(1)));
else if (command === "uninstall") uninstall();
else if (command === "chrome-token") process.stdout.write(`${loadOrCreateChromeToken()}\n`);
else if (command === "doctor") runDoctor({ home, label: LABEL }).then((ok) => process.exit(ok ? 0 : 1));
else if (command === undefined || command === "run") run().catch((error: unknown) => (log(error instanceof Error ? error.message : String(error)), process.exit(1)));
else (console.error("usage: mac-companion.ts [run] | pair <hub url> <client id> (secret on stdin) | install | uninstall | chrome-token | doctor"), process.exit(64));
