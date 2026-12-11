import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

import { allowed, guardOwnFiles, within, type Allowlist } from "../agent/lib/mac/allowlist";
import { BUCKET_NAMES, type Bucket, type Classified } from "../agent/lib/mac/buckets";
import { rankFolders } from "../agent/lib/mac/sounds";
import { isReadOnlyGit, probeCall, settle, Unclear, type Inspect } from "../agent/lib/mac/probe";
import { browseInChrome, type ChromeClient } from "./chrome-browse";
import type { McpHost } from "./mcp-host";
import { realSenses, runSense, SenseRefused, type Senses } from "./senses";

/**
 * What the companion does on the Mac for each call (docs/mac.md, plan M2.2).
 * Every call is checked against the allowlist file on this Mac before it
 * runs, whatever the hub said: that file is the boundary. Nothing goes
 * through a shell, and folders are compared with links resolved.
 */
export type Exec = (file: string, args: readonly string[], options: { cwd?: string; timeoutMs: number }) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface Machine {
  readonly exec: Exec;
  readonly realpath: (path: string) => Promise<string>;
  readonly writeFile: (path: string, content: string) => Promise<void>;
  /** What is at a path, links not followed (lstat). Without it, a path realpath resolves is taken as a file. */
  readonly kind?: (path: string) => Promise<"missing" | "file" | "dir" | "link" | "other">;
  /** A fingerprint of a file's content. Without it, its resolved path. */
  readonly fingerprint?: (path: string) => Promise<string>;
  /** The folders directly inside a folder, by name, links not followed. Without it, none. */
  readonly folders?: (path: string) => Promise<string[]>;
  /** Files, folders and scratch space for seeing (companion/senses); the real ones by default. */
  readonly senses?: Partial<Omit<Senses, "exec">>;
  /** Connected Chrome extension bridge; when active, `browse` runs in the owner's shared tabs. */
  readonly chrome?: ChromeClient;
  /** Local stdio MCP host (companion/mcp-host), configured by `mcp.json`. */
  readonly mcp?: McpHost;
}

export const realMachine: Machine = {
  exec: (file, args, options) =>
    new Promise((resolve) => {
      execFile(file, [...args], { cwd: options.cwd, timeout: options.timeoutMs, maxBuffer: 2 * 1024 * 1024, env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME ?? "" } as unknown as NodeJS.ProcessEnv, encoding: "utf8" }, (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1;
        resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && typeof (error as { code?: unknown }).code !== "number" ? error.message : "")) });
      });
    }),
  realpath: (path) => realpath(path),
  writeFile: (path, content) => writeFile(path, content, "utf8"),
  kind: (path) =>
    lstat(path).then(
      (info) => (info.isSymbolicLink() ? "link" : info.isFile() ? "file" : info.isDirectory() ? "dir" : "other"),
      (error: NodeJS.ErrnoException) => (error.code === "ENOENT" || error.code === "ENOTDIR" ? "missing" : Promise.reject(error)),
    ),
  // The content's hash, or for a file over 16 MB its size and time, so a probe never reads much.
  fingerprint: async (path) => {
    const info = await lstat(path);
    if (info.size > 16 * 1024 * 1024) return `${info.size}:${info.mtimeMs}`;
    return createHash("sha256").update(await readFile(path)).digest("hex").slice(0, 16);
  },
  folders: (path) => readdir(path, { withFileTypes: true }).then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name), () => []),
};

/** Never looked through for a folder: hidden ones, app data, installed packages. */
const SKIP = /^(\.|Library$|node_modules$|Applications$)/;

/** The folders under some roots, a few levels down, for mac_find to rank by name; bounded in count and time. */
async function foldersUnder(machine: Machine, roots: readonly string[], depth = 4, most = 20_000, ms = 5_000): Promise<string[]> {
  const found: string[] = [];
  const until = Date.now() + ms;
  let level = roots.map((root) => root.replace(/\/+$/, ""));
  for (let down = 0; down < depth && level.length > 0 && found.length < most && Date.now() < until; down += 1) {
    const next: string[] = [];
    for (const folder of level) {
      if (found.length >= most || Date.now() >= until) break;
      for (const name of (await machine.folders?.(folder)) ?? []) if (!SKIP.test(name)) next.push(`${folder}/${name}`);
    }
    found.push(...next);
    level = next;
  }
  return found.slice(0, most);
}

const cap = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text);

/** agent-desktop, in its own session so a ref can only come from a look this companion took. */
const desktop = (machine: Machine, args: readonly string[]) => machine.exec("agent-desktop", ["--session", "eve-companion", ...args], { timeoutMs: 45_000 });

/**
 * agent-browser, in its own session and Chrome profile on this Mac (sign-ins made there stay), so the
 * Bots' browsing never touches the person's own tabs.
 */
const PROFILE = `${process.env.HOME ?? ""}/Library/Application Support/eve-bot/chrome`;
const browser = (machine: Machine, args: readonly string[]) => machine.exec("agent-browser", ["--session", "eve-companion", "--profile", PROFILE, ...args], { timeoutMs: 60_000 });

export class Refused extends Error {}

function check(list: Allowlist, request: Parameters<typeof allowed>[1]) {
  const verdict = allowed(list, request);
  if (!verdict.ok) throw new Refused(verdict.reason);
}

/** git as the companion runs it for itself: no lock taken, and no fsmonitor or hook from the repository's config runs. */
const SAFE_GIT = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

/**
 * What a probe may do on this Mac: read, never change (agent/lib/mac/probe).
 * git runs only its read commands, with no hooks, fsmonitor or lock; the
 * browser and the apps only answer `get`. Anything else is refused here,
 * whatever a probe asks for.
 */
export function readOnly(machine: Machine): Inspect {
  const only = (ok: boolean, what: string) => {
    if (!ok) throw new Unclear(`a probe only reads, and ${what} is not a read`);
  };
  return {
    git: async (cwd, args) => {
      only(isReadOnlyGit(args) && isAbsolute(cwd), `git ${args.slice(0, 2).join(" ")}`);
      return machine.exec("git", [...SAFE_GIT, "-C", cwd, ...args], { timeoutMs: 10_000 });
    },
    // A Mac that cannot look at a path cannot say it is missing: the probe cannot tell, so the stricter bucket.
    kind: async (path) => (machine.kind ? machine.kind(path) : Promise.reject(new Unclear("this Mac cannot see what is at a path"))),
    fingerprint: async (path) => (machine.fingerprint ? machine.fingerprint(path) : Promise.reject(new Unclear("this Mac cannot read a file's content"))),
    realpath: (path) => machine.realpath(path).catch(() => null),
    browser: async (args) => (only(args[0] === "get", `agent-browser ${args[0]}`), browser(machine, args)),
    desktop: async (args) => (only(args[0] === "get", `agent-desktop ${args[0]}`), desktop(machine, args)),
  };
}

/** How long a probe may take: past it, the call is destructive. */
export const PROBE_MS = 15_000;

/**
 * A call's bucket as this Mac sees it (agent/lib/mac/buckets): what the hub
 * decides from the arguments, then what a probe finds it would actually do
 * now (agent/lib/mac/probe): a push with nothing to send, a checkout that only
 * switches branch, a file that is not there to overwrite. A probe that fails,
 * runs out of time or cannot tell makes it destructive. Nothing is probed for
 * a call the allowlist refuses: runCall refuses it next.
 */
export async function classifyOnMac(list: Allowlist, tool: string, args: Record<string, unknown>, machine: Machine = realMachine, probeMs = PROBE_MS): Promise<Classified> {
  const found = await probeOnMac(list, tool, args, machine, probeMs);
  // A long effect (rm of many files) goes to the hub and back as its hash, so it still matches when it runs.
  const long = found.effect !== undefined && found.effect.length > 1_000;
  return long ? { ...found, effect: `sha256:${createHash("sha256").update(found.effect!).digest("hex")}` } : found;
}

async function probeOnMac(list: Allowlist, tool: string, args: Record<string, unknown>, machine: Machine, probeMs: number): Promise<Classified> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
  if (tool === "do" && !allowed(list, { kind: "app", name: text("app") }).ok) return settle(list, tool, args, null);
  let cwd: string | undefined;
  if (tool === "run") {
    const argv = Array.isArray(args.argv) ? args.argv.map(String) : [];
    cwd = isAbsolute(text("cwd")) ? ((await machine.realpath(text("cwd")).catch(() => null)) ?? undefined) : undefined;
    if (cwd === undefined || !allowed(list, { kind: "command", argv, cwd }).ok) return settle(list, tool, args, null);
  }
  if (tool === "write" && !isAbsolute(text("path"))) return settle(list, tool, args, null);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Unclear("it took too long to check")), probeMs)));
  try {
    const probed = await Promise.race([probeCall(list, tool, args, readOnly(machine), cwd), late]);
    return settle(list, tool, args, probed);
  } catch (error) {
    return settle(list, tool, args, error instanceof Error ? error : new Unclear(String(error)));
  } finally {
    clearTimeout(timer);
  }
}

/** The bucket the hub says a person approved; anything else (an older hub, no approval) counts as safe only. */
const approvedOf = (args: Record<string, unknown>): Bucket => (args.approved === 2 || args.approved === 3 ? args.approved : 1);

/**
 * Runs one call; throws Refused for anything this Mac's allowlist does not
 * allow, that is riskier than what was approved, or that would now do
 * something other than what was approved (its probe's effect has changed).
 */
export async function runCall(list: Allowlist, tool: string, args: Record<string, unknown>, machine: Machine = realMachine, onBucket?: (bucket: Bucket, found: Classified) => void): Promise<unknown> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
  // The companion's own files are out of reach for every tool, whatever the allowlist says.
  const own = guardOwnFiles(args);
  if (!own.ok) throw new Refused(own.reason);
  // The hub's question before it makes a card: how this Mac classifies a call. It only looks.
  if (tool === "classify") {
    const inner = typeof args.call === "object" && args.call !== null ? (args.call as { tool?: unknown; args?: unknown }) : {};
    const innerArgs = typeof inner.args === "object" && inner.args !== null ? (inner.args as Record<string, unknown>) : {};
    const found = await classifyOnMac(list, String(inner.tool ?? ""), innerArgs, machine);
    return { bucket: found.bucket, why: found.why, ...(found.phrase ? { phrase: found.phrase } : {}), ...(found.effect !== undefined ? { effect: found.effect } : {}), ...(found.noop ? { noop: true } : {}) };
  }
  // Probed again right before it runs, whatever the hub said: a call riskier than what the person approved never runs.
  const found = await classifyOnMac(list, tool, args, machine);
  onBucket?.(found.bucket, found);
  const approved = approvedOf(args);
  if (found.bucket > approved) {
    throw new Refused(`This is ${BUCKET_NAMES[found.bucket]} (${found.why}), but it was approved as ${BUCKET_NAMES[approved]}. Nothing was done. Ask again: ${found.bucket === 3 ? `it needs a spoken "yes, ${found.phrase?.text ?? "do it"}" on the charm` : "it needs a person's approval"}.`);
  }
  // Nor one that would now do something else: more commits to send, new changes to throw away, another button.
  const approvedEffect = typeof args.effect === "string" ? args.effect : null;
  if (approvedEffect !== null && found.effect !== approvedEffect) {
    throw new Refused(`What this would do has changed since it was approved: then "${approvedEffect}", now ${found.effect !== undefined ? `"${found.effect}" (${found.why})` : `it cannot be checked (${found.why})`}. Nothing was done. Ask again, so the person sees what it would do now.`);
  }
  switch (tool) {
    case "run": {
      const argv = Array.isArray(args.argv) ? args.argv.map(String) : [];
      if (!isAbsolute(text("cwd"))) throw new Refused("A command needs an absolute folder to run in.");
      const cwd = await machine.realpath(text("cwd"));
      check(list, { kind: "command", argv, cwd });
      // It would change nothing (a push with nothing to send): it is not run at all.
      if (found.noop === true) return { exitCode: 0, stdout: "", stderr: "", notRun: `Not run: ${found.why}.` };
      const out = await machine.exec(argv[0]!, argv.slice(1), { cwd, timeoutMs: 60_000 });
      return { exitCode: out.code, stdout: cap(out.stdout, 20_000), stderr: cap(out.stderr, 6_000) };
    }
    case "find": {
      // A folder by what it sounds like (speech to text hears "eve-bot" as "ive bot"): only where this Mac lets eve read.
      if (text("name").trim() === "") throw new Refused("Say what the folder is called.");
      const roots = list.open ? [process.env.HOME ?? ""] : [...list.writeFolders, ...(list.readFolders ?? [])];
      return { heard: text("name"), folders: rankFolders(text("name"), await foldersUnder(machine, roots.filter(isAbsolute))) };
    }
    case "look": {
      check(list, { kind: "app", name: text("app") });
      // Several windows: the one whose title has the words asked for, else the focused one; the others are named, to ask for.
      const listed = await desktop(machine, ["list-windows", "--app", text("app")]);
      const windows = (((): { id: string; title: string; is_focused?: boolean }[] => {
        try {
          const data = (JSON.parse(listed.stdout) as { data?: unknown }).data;
          return Array.isArray(data) ? data.filter((w) => typeof w?.id === "string").map((w) => ({ id: w.id, title: String(w.title ?? ""), is_focused: w.is_focused === true })) : [];
        } catch {
          return [];
        }
      })());
      const wanted = text("window").toLowerCase();
      const pick = windows.length < 2 ? null : (windows.find((w) => wanted !== "" && w.title.toLowerCase().includes(wanted)) ?? windows.find((w) => w.is_focused) ?? windows[0]!);
      const out = await desktop(machine, pick === null ? ["snapshot", "--app", text("app"), "-i", "--compact"] : ["snapshot", "--window-id", pick.id, "-i", "--compact"]);
      if (out.code !== 0) throw new Error(cap(out.stderr || out.stdout, 2_000));
      return { app: text("app"), window: cap(out.stdout, 30_000), ...(pick !== null ? { shown: pick.title, otherWindows: windows.filter((w) => w !== pick).map((w) => w.title) } : {}) };
    }
    case "do": {
      const action = text("action");
      check(list, action === "open_url" ? { kind: "url", url: text("url") } : { kind: "app", name: text("app") });
      check(list, { kind: "app", name: text("app") });
      const command: Record<string, string[]> = {
        launch: ["launch", text("app")],
        close_app: ["close-app", text("app")],
        click: ["click", text("ref")],
        type: ["type", text("ref"), text("text")],
        press: ["press", text("text"), "--app", text("app")],
        // Through Accessibility, never the pointer: the owner's mouse stays theirs.
        scroll: ["scroll", text("ref"), "--direction", ["up", "down", "left", "right"].includes(text("text")) ? text("text") : "down"],
        right_click: ["right-click", text("ref")],
        select: ["select", text("ref"), text("text")],
        toggle: ["toggle", text("ref")],
      };
      if (action === "open_folder") {
        // Only a folder, opened in the app: `open` on a file could run it.
        const folder = isAbsolute(text("path")) ? await machine.realpath(text("path")).catch(() => null) : null;
        if (folder === null || (machine.kind !== undefined && (await machine.kind(folder)) !== "dir")) throw new Refused(`${text("path")} is not a folder on this Mac.`);
        if (!list.open && !within(folder, [...list.writeFolders, ...(list.readFolders ?? [])])) throw new Refused(`${folder} is outside the folders this Mac allows.`);
        const opened = await machine.exec("/usr/bin/open", ["-a", text("app"), folder], { timeoutMs: 20_000 });
        if (opened.code !== 0) throw new Error(cap(opened.stderr || opened.stdout, 2_000));
        return { done: action, folder };
      }
      if (action === "type" && text("app") === "Terminal") {
        // A terminal's text area has no field to set, and keystrokes would land in whatever has focus:
        // Terminal runs the line itself, in its front window. The words go in as an argument, never as script.
        const ran = await machine.exec("/usr/bin/osascript", ["-e", "on run argv", "-e", 'tell application "Terminal" to do script (item 1 of argv) in front window', "-e", "end run", "--", text("text")], { timeoutMs: 20_000 });
        if (ran.code !== 0) throw new Error(cap(ran.stderr || ran.stdout, 2_000));
        return { done: action, detail: "run in Terminal's front window" };
      }
      const out = action === "open_url" ? await machine.exec("/usr/bin/open", ["-a", text("app"), text("url")], { timeoutMs: 20_000 }) : command[action] ? await desktop(machine, command[action]!) : null;
      if (out === null) throw new Refused(`"${action}" is not something the companion does.`);
      if (out.code !== 0) throw new Error(cap(out.stderr || out.stdout, 2_000));
      return { done: action, detail: cap(out.stdout, 4_000) };
    }
    case "browse": {
      if (machine.chrome?.connected()) {
        return browseInChrome(machine.chrome, args, (url) => check(list, { kind: "url", url }), (reason) => { throw new Refused(reason); });
      }
      const action = text("action");
      if (action === "open") check(list, { kind: "url", url: text("url") });
      const step: Record<string, string[]> = {
        open: ["open", text("url")],
        look: ["snapshot", "-i"],
        read: ["get", "text", "body"],
        click: ["click", text("ref")],
        fill: ["fill", text("ref"), text("text")],
        press: ["press", text("text")],
      };
      if (step[action] === undefined) throw new Refused(`"${action}" is not something the companion's browser does.`);
      const out = await browser(machine, step[action]!);
      if (out.code !== 0) throw new Error(cap(out.stderr || out.stdout, 2_000));
      // Wherever it ended up, nothing comes back from a site the Mac does not allow.
      const at = (await browser(machine, ["get", "url"])).stdout.trim();
      check(list, { kind: "url", url: at });
      const page = action === "open" ? (await browser(machine, ["snapshot", "-i"])).stdout : out.stdout;
      return { url: at, page: cap(page, 30_000) };
    }
    case "shortcut": {
      // The owner's Shortcuts by name, and the clipboard set; the words go in as arguments, never as script.
      check(list, { kind: "app", name: "Shortcuts" });
      const action = text("action");
      const out =
        action === "list" ? await machine.exec("/usr/bin/shortcuts", ["list"], { timeoutMs: 20_000 })
        : action === "run" ? await machine.exec("/usr/bin/shortcuts", ["run", text("name")], { timeoutMs: 120_000 })
        : action === "copy" ? await machine.exec("/usr/bin/osascript", ["-e", "on run argv", "-e", "set the clipboard to (item 1 of argv)", "-e", "end run", "--", text("text")], { timeoutMs: 10_000 })
        : null;
      if (out === null) throw new Refused(`"${action}" is not something the companion does with Shortcuts.`);
      if (out.code !== 0) throw new Error(cap(out.stderr || out.stdout, 2_000));
      return action === "list" ? { shortcuts: out.stdout.split("\n").filter(Boolean).slice(0, 300) } : { done: action, ...(action === "run" ? { name: text("name"), output: cap(out.stdout, 4_000) } : {}) };
    }
    case "mcp": {
      check(list, { kind: "app", name: "MCP" });
      if (!machine.mcp?.configured()) throw new Refused("No local MCP servers are configured on this Mac.");
      const action = text("action");
      if (action === "list") return machine.mcp.list();
      if (action === "call") {
        const callArgs = typeof args.args === "object" && args.args !== null && !Array.isArray(args.args) ? (args.args as Record<string, unknown>) : {};
        return machine.mcp.call(text("server"), text("tool"), callArgs);
      }
      throw new Refused(`"${action}" is not something the companion does with MCP.`);
    }
    case "write": {
      const path = text("path");
      if (!isAbsolute(path)) throw new Refused("A file needs an absolute path.");
      // Its folder resolved, and the file itself when it exists already (it may be a link): both must stay inside.
      const folder = await machine.realpath(dirname(path));
      check(list, { kind: "write", path, realPath: `${folder}/${path.split("/").pop()}` });
      const itself = await machine.realpath(path).catch(() => null);
      if (itself !== null) check(list, { kind: "write", path, realPath: itself });
      // A link that leads nowhere would be written through to wherever it names: never.
      else if (machine.kind !== undefined && (await machine.kind(path)) === "link") throw new Refused(`${path} is a link to something that does not exist; the companion does not write through it.`);
      await machine.writeFile(path, text("content"));
      return { written: path, bytes: Buffer.byteLength(text("content")) };
    }
    default: {
      // Seeing (companion/senses): it only reads, and refuses passwords, private windows and folders it may not read.
      const senses: Senses = { ...realSenses, ...machine.senses, exec: machine.exec };
      const seen = await runSense(list, tool, args, senses).catch((error: unknown) => Promise.reject(error instanceof SenseRefused ? new Refused(error.message) : error));
      if (seen !== undefined) return seen;
      throw new Refused(`"${tool}" is not something the companion does.`);
    }
  }
}
