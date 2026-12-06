import { execFile } from "node:child_process";
import { realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

import { allowed, guardOwnFiles, type Allowlist } from "../agent/lib/mac/allowlist";
import { BUCKET_NAMES, classifyCall, labelled, phraseOf, stricter, type Bucket, type Classified } from "../agent/lib/mac/buckets";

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
};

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
 * A call's bucket as this Mac sees it (agent/lib/mac/buckets): what the hub
 * decides from the arguments, raised by what only the Mac knows. A click is
 * destructive when what it presses says send, pay or delete (or cannot be
 * read); a write is when it would replace a file git cannot bring back.
 */
export async function classifyOnMac(list: Allowlist, tool: string, args: Record<string, unknown>, machine: Machine = realMachine): Promise<Classified> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
  const base = classifyCall(list, tool, args);
  const unreadable: Classified = { bucket: 3, why: "what it presses could not be read", phrase: phraseOf("click") };
  // Nothing is probed for a call the allowlist refuses anyway: runCall refuses it next.
  if (tool === "do" && !allowed(list, { kind: "app", name: text("app") }).ok) return base;
  if (tool === "write") {
    const folder = isAbsolute(text("path")) ? await machine.realpath(dirname(text("path"))).catch(() => null) : null;
    if (folder === null || !allowed(list, { kind: "write", path: text("path"), realPath: `${folder}/${text("path").split("/").pop()}` }).ok) return base;
  }
  if ((tool === "browse" || tool === "do") && text("action") === "click") {
    const ref = text("ref");
    const reads = tool === "browse" ? [["get", "text", ref], ["get", "attr", ref, "type"], ["get", "attr", ref, "value"]] : [["get", ref], ["get", ref, "--property", "title"]];
    const outs = await Promise.all(reads.map((step) => (tool === "browse" ? browser(machine, step) : desktop(machine, step)).catch(() => null)));
    if (outs[0] === null || outs[0]!.code !== 0) return stricter(base, unreadable);
    const label = outs.map((out) => (out?.code === 0 ? out.stdout.trim() : "")).join(" ");
    return stricter(base, labelled(label) ?? (/\bsubmit\b/i.test(outs[1]?.stdout ?? "") ? { bucket: 3, why: "a form's submit button", phrase: phraseOf("submit") } : base));
  }
  if (tool === "write" && isAbsolute(text("path"))) {
    const path = text("path");
    const exists = await machine.realpath(path).then(() => true, () => false);
    if (!exists) return base;
    // An existing file is safe to replace only when git holds it as it is now, so it can be restored.
    const folder = dirname(path), name = path.split("/").pop()!;
    const tracked = await machine.exec("git", [...SAFE_GIT, "-C", folder, "ls-files", "--error-unmatch", "--", name], { timeoutMs: 10_000 }).catch(() => null);
    const clean = await machine.exec("git", [...SAFE_GIT, "-C", folder, "status", "--porcelain", "--", name], { timeoutMs: 10_000 }).catch(() => null);
    if (tracked?.code === 0 && clean?.code === 0 && clean.stdout.trim() === "") return base;
    return stricter(base, { bucket: 3, why: `it replaces ${name}, which git cannot bring back`, phrase: phraseOf("overwrite", name) });
  }
  return base;
}

/** The bucket the hub says a person approved; anything else (an older hub, no approval) counts as safe only. */
const approvedOf = (args: Record<string, unknown>): Bucket => (args.approved === 2 || args.approved === 3 ? args.approved : 1);

/** Runs one call; throws Refused for anything this Mac's allowlist does not allow, or that is riskier than what was approved. */
export async function runCall(list: Allowlist, tool: string, args: Record<string, unknown>, machine: Machine = realMachine, onBucket?: (bucket: Bucket) => void): Promise<unknown> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
  // The companion's own files are out of reach for every tool, whatever the allowlist says.
  const own = guardOwnFiles(args);
  if (!own.ok) throw new Refused(own.reason);
  // The hub's question before it makes a card: how this Mac classifies a call. It only looks.
  if (tool === "classify") {
    const inner = typeof args.call === "object" && args.call !== null ? (args.call as { tool?: unknown; args?: unknown }) : {};
    const innerArgs = typeof inner.args === "object" && inner.args !== null ? (inner.args as Record<string, unknown>) : {};
    const found = await classifyOnMac(list, String(inner.tool ?? ""), innerArgs, machine);
    return { bucket: found.bucket, why: found.why, ...(found.phrase ? { phrase: found.phrase } : {}) };
  }
  // Checked again here, whatever the hub said: a call riskier than what the person approved never runs.
  const found = await classifyOnMac(list, tool, args, machine);
  onBucket?.(found.bucket);
  const approved = approvedOf(args);
  if (found.bucket > approved) {
    throw new Refused(`This is ${BUCKET_NAMES[found.bucket]} (${found.why}), but it was approved as ${BUCKET_NAMES[approved]}. Ask again: ${found.bucket === 3 ? `it needs a spoken "yes, ${found.phrase?.text ?? "do it"}" on the charm` : "it needs a person's approval"}.`);
  }
  switch (tool) {
    case "run": {
      const argv = Array.isArray(args.argv) ? args.argv.map(String) : [];
      if (!isAbsolute(text("cwd"))) throw new Refused("A command needs an absolute folder to run in.");
      const cwd = await machine.realpath(text("cwd"));
      check(list, { kind: "command", argv, cwd });
      const out = await machine.exec(argv[0]!, argv.slice(1), { cwd, timeoutMs: 60_000 });
      return { exitCode: out.code, stdout: cap(out.stdout, 20_000), stderr: cap(out.stderr, 6_000) };
    }
    case "look": {
      check(list, { kind: "app", name: text("app") });
      const out = await desktop(machine, ["snapshot", "--app", text("app"), "-i", "--compact"]);
      if (out.code !== 0) throw new Error(cap(out.stderr || out.stdout, 2_000));
      return { app: text("app"), window: cap(out.stdout, 30_000) };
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
      };
      const out = action === "open_url" ? await machine.exec("/usr/bin/open", ["-a", text("app"), text("url")], { timeoutMs: 20_000 }) : command[action] ? await desktop(machine, command[action]!) : null;
      if (out === null) throw new Refused(`"${action}" is not something the companion does.`);
      if (out.code !== 0) throw new Error(cap(out.stderr || out.stdout, 2_000));
      return { done: action, detail: cap(out.stdout, 4_000) };
    }
    case "browse": {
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
    case "write": {
      const path = text("path");
      if (!isAbsolute(path)) throw new Refused("A file needs an absolute path.");
      // Its folder resolved, and the file itself when it exists already (it may be a link): both must stay inside.
      const folder = await machine.realpath(dirname(path));
      check(list, { kind: "write", path, realPath: `${folder}/${path.split("/").pop()}` });
      const itself = await machine.realpath(path).catch(() => null);
      if (itself !== null) check(list, { kind: "write", path, realPath: itself });
      await machine.writeFile(path, text("content"));
      return { written: path, bytes: Buffer.byteLength(text("content")) };
    }
    default:
      throw new Refused(`"${tool}" is not something the companion does.`);
  }
}
