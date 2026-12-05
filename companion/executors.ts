import { execFile } from "node:child_process";
import { realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

import { allowed, guardOwnFiles, type Allowlist } from "../agent/lib/mac/allowlist";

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

/** Runs one call; throws Refused for anything this Mac's allowlist does not allow. */
export async function runCall(list: Allowlist, tool: string, args: Record<string, unknown>, machine: Machine = realMachine): Promise<unknown> {
  const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
  // The companion's own files are out of reach for every tool, whatever the allowlist says.
  const own = guardOwnFiles(args);
  if (!own.ok) throw new Refused(own.reason);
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
