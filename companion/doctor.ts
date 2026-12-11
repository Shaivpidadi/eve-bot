import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Read-only health check (`npm run companion doctor`) and in-process TCC probes for the Mac companion. */
export interface ExecOut { readonly code: number; readonly stdout: string; readonly stderr: string }
export interface CompanionAccess { readonly accessibility: boolean; readonly screenRecording: boolean; readonly checkedAt: string }
export interface DoctorCheck { readonly name: string; readonly ok: boolean; readonly detail: string }

export interface ProbeDeps {
  readonly now: () => number;
  readonly exec: (file: string, args: readonly string[], timeoutMs: number) => Promise<ExecOut>;
  readonly scratch: () => Promise<{ dir: string; done: () => Promise<void> }>;
}

export interface DoctorDeps {
  readonly home: string;
  readonly label: string;
  readonly uid: number;
  readonly now: () => number;
  readonly exec: (file: string, args: readonly string[], timeoutMs: number) => Promise<ExecOut>;
  readonly readText: (path: string) => Promise<string | null>;
  readonly fetchProbe: (url: string, timeoutMs: number) => Promise<{ ok: boolean; status: number }>;
}

export const ACCESS_PROBE_MS = 5 * 60_000;
const STATUS_MAX_AGE_MS = 2 * 60_000;
const PROBE_PATH = "/bot/v1/setup/probe";
const CHROME_HINT = "load the extension from companion/chrome and paste `npm run companion chrome-token`";
const TOOL_ENV = { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME ?? "" } as unknown as NodeJS.ProcessEnv;

const defaultExec = (file: string, args: readonly string[], timeoutMs: number): Promise<ExecOut> =>
  new Promise((resolve) => {
    execFile(file, [...args], { timeout: timeoutMs, maxBuffer: 1024 * 1024, env: TOOL_ENV, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
      const errText = stderr || (error && typeof (error as { code?: unknown }).code !== "number" ? error.message : "");
      resolve({ code, stdout: String(stdout), stderr: String(errText) });
    });
  });

const defaultScratch = async () => {
  const dir = await mkdtemp(join(tmpdir(), "eve-doctor-"));
  return { dir, done: () => rm(dir, { recursive: true, force: true }) };
};

export function defaultDoctorDeps(options: { readonly home: string; readonly label: string }): DoctorDeps {
  return {
    home: options.home,
    label: options.label,
    uid: process.getuid?.() ?? 501,
    now: () => Date.now(),
    exec: defaultExec,
    readText: (path) => readFile(path, "utf8").catch(() => null),
    fetchProbe: async (url, timeoutMs) => {
      const response = await fetch(url, { redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
      return { ok: response.ok, status: response.status };
    },
  };
}

const firstLine = (value: string) => value.trim().split("\n")[0]?.trim() ?? "";

function parseWindowId(stdout: string): string | null {
  try {
    const list = (JSON.parse(stdout) as { data?: unknown }).data;
    if (!Array.isArray(list)) return null;
    const rows = list.filter((w): w is { id: string; is_focused?: boolean } => typeof w === "object" && w !== null && typeof (w as { id?: unknown }).id === "string");
    return (rows.find((w) => w.is_focused === true) ?? rows[0])?.id ?? null;
  } catch {
    return null;
  }
}

async function frontAppName(exec: ProbeDeps["exec"]): Promise<string> {
  const front = (await exec("/usr/bin/lsappinfo", ["front"], 3_000)).stdout.trim();
  if (front === "") return "";
  const info = (await exec("/usr/bin/lsappinfo", ["info", "-only", "name", front], 3_000)).stdout;
  return /"([^"]+)"/.exec(info)?.[1] ?? /"LSDisplayName"="([^"]+)"/.exec(info)?.[1] ?? "";
}

/** Runs inside the companion process so macOS checks TCC for the companion's own node binary. */
export async function probePermissions(deps: ProbeDeps = { now: () => Date.now(), exec: defaultExec, scratch: defaultScratch }): Promise<CompanionAccess> {
  const app = await frontAppName(deps.exec).catch(() => "");
  const listed = await deps.exec("agent-desktop", app !== "" ? ["list-windows", "--app", app] : ["list-windows"], 10_000);
  const axText = `${listed.stdout}\n${listed.stderr}`;
  const accessibility = listed.code === 0 && !axText.includes("PERM_DENIED") && !/Accessibility permission/i.test(axText);

  const windowId = accessibility ? parseWindowId(listed.stdout) : null;
  let screenRecording = false;
  const work = await deps.scratch();
  try {
    const file = join(work.dir, "shot.png");
    const shot = await deps.exec("agent-desktop", windowId !== null ? ["screenshot", "--window-id", windowId, file] : ["screenshot", "--screen", "0", file], 15_000);
    const srText = `${shot.stdout}\n${shot.stderr}`;
    screenRecording = shot.code === 0 && !srText.includes("PERM_DENIED") && !/screen\s*(recording)?\s*permission|not authorized|CGDisplay/i.test(srText);
  } finally {
    await work.done();
  }
  return { accessibility, screenRecording, checkedAt: new Date(deps.now()).toISOString() };
}

async function checkBinary(deps: DoctorDeps, bin: string): Promise<DoctorCheck> {
  const out = await deps.exec(bin, ["--version"], 5_000);
  return out.code === 0
    ? { name: bin, ok: true, detail: firstLine(out.stdout || out.stderr) || "installed" }
    : { name: bin, ok: false, detail: `not found on PATH (${firstLine(out.stderr || out.stdout) || `exit ${out.code}`})` };
}

async function checkLaunchAgent(deps: DoctorDeps): Promise<DoctorCheck> {
  const target = `gui/${deps.uid}/${deps.label}`;
  const out = await deps.exec("/bin/launchctl", ["print", target], 5_000);
  if (out.code !== 0) return { name: "launchagent", ok: false, detail: `not loaded (${target}) — run \`npm run companion install\`` };
  const state = /\bstate\s*=\s*(\S+)/.exec(out.stdout)?.[1];
  return { name: "launchagent", ok: true, detail: state ? `loaded (${target}, ${state})` : `loaded (${target})` };
}

const accessLine = (name: string, label: string, flag: unknown, node: string): DoctorCheck =>
  typeof flag !== "boolean"
    ? { name, ok: false, detail: "not reported in status.json (restart companion)" }
    : flag
      ? { name, ok: true, detail: "granted" }
      : { name, ok: false, detail: `off — System Settings > Privacy & Security > ${label}, add ${node}` };

async function checkCompanionStatus(deps: DoctorDeps): Promise<[DoctorCheck, DoctorCheck, DoctorCheck, DoctorCheck]> {
  const raw = await deps.readText(join(deps.home, "status.json"));
  const down = (): [DoctorCheck, DoctorCheck, DoctorCheck, DoctorCheck] => [
    { name: "node", ok: false, detail: "companion not running" },
    { name: "accessibility", ok: false, detail: "companion not running" },
    { name: "screen recording", ok: false, detail: "companion not running" },
    { name: "chrome bridge", ok: false, detail: `companion not running — ${CHROME_HINT}` },
  ];
  if (raw === null) return down();
  let status: { at?: unknown; node?: unknown; chrome?: unknown; access?: { accessibility?: unknown; screenRecording?: unknown } };
  try { status = JSON.parse(raw) as typeof status; } catch { return down(); }
  const atMs = typeof status.at === "string" ? Date.parse(status.at) : NaN;
  if (!Number.isFinite(atMs) || deps.now() - atMs > STATUS_MAX_AGE_MS) return down();

  const node = typeof status.node === "string" && status.node.trim() !== "" ? status.node.trim() : null;
  const nodeCheck: DoctorCheck = node !== null ? { name: "node", ok: true, detail: node } : { name: "node", ok: false, detail: "not reported in status.json (restart companion)" };
  const targetNode = node ?? "the companion's node binary";
  const access = typeof status.access === "object" && status.access !== null ? status.access : null;
  const axCheck = accessLine("accessibility", "Accessibility", access?.accessibility, targetNode);
  const srCheck = accessLine("screen recording", "Screen Recording", access?.screenRecording, targetNode);
  const chromeCheck: DoctorCheck = status.chrome === true ? { name: "chrome bridge", ok: true, detail: "connected" } : { name: "chrome bridge", ok: false, detail: `not connected — ${CHROME_HINT}` };
  return [nodeCheck, axCheck, srCheck, chromeCheck];
}

async function checkHub(deps: DoctorDeps): Promise<DoctorCheck> {
  const raw = await deps.readText(join(deps.home, "companion.json"));
  if (raw === null) return { name: "hub", ok: false, detail: "not paired (companion.json missing)" };
  let hub = "";
  try { hub = String((JSON.parse(raw) as { hub?: unknown }).hub ?? "").replace(/\/+$/, ""); } catch { return { name: "hub", ok: false, detail: "unreadable companion.json" }; }
  if (hub === "") return { name: "hub", ok: false, detail: "no hub URL in companion.json" };
  try {
    const res = await deps.fetchProbe(`${hub}${PROBE_PATH}`, 5_000);
    if (res.ok) return { name: "hub", ok: true, detail: `reachable (${hub})` };
    if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) return { name: "hub", ok: true, detail: `reachable (${hub}, protected HTTP ${res.status})` };
    return { name: "hub", ok: false, detail: `unreachable (${hub}, HTTP ${res.status})` };
  } catch (error) {
    return { name: "hub", ok: false, detail: `unreachable (${hub}: ${error instanceof Error ? error.message : String(error)})` };
  }
}

export async function checkDoctor(deps: DoctorDeps): Promise<DoctorCheck[]> {
  const [[node, accessibility, screenRecording, chrome], desktop, browser, launchAgent, hub] = await Promise.all([
    checkCompanionStatus(deps),
    checkBinary(deps, "agent-desktop"),
    checkBinary(deps, "agent-browser"),
    checkLaunchAgent(deps),
    checkHub(deps),
  ]);
  return [node, desktop, browser, accessibility, screenRecording, launchAgent, chrome, hub];
}

export const formatDoctor = (checks: readonly DoctorCheck[]): string =>
  checks.map((c) => `${c.ok ? "[ok]  " : "[FAIL]"} ${c.name}: ${c.detail}`).join("\n");

export async function runDoctor(options: { readonly home: string; readonly label: string }): Promise<boolean> {
  const checks = await checkDoctor(defaultDoctorDeps(options));
  process.stdout.write(`${formatDoctor(checks)}\n`);
  return checks.every((c) => c.ok);
}
