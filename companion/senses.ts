import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join } from "node:path";

import { within, type Allowlist } from "../agent/lib/mac/allowlist";
import { touchesSecrets } from "../agent/lib/mac/buckets";

/**
 * What eve can see on the Mac without changing anything (plan: reach the
 * whole Mac, phase 1): what is in front, a picture of one window, the
 * owner's files through Spotlight, and the clipboard. All of it only reads,
 * so it runs without asking; each answer is data from the Mac, never
 * instructions.
 */
export interface Senses {
  readonly exec: (file: string, args: readonly string[], options: { cwd?: string; timeoutMs: number }) => Promise<{ code: number; stdout: string; stderr: string }>;
  readonly readBytes: (path: string) => Promise<Uint8Array>;
  readonly entries: (path: string) => Promise<{ name: string; dir: boolean; size: number; modified: string }[]>;
  readonly scratch: () => Promise<{ dir: string; done: () => Promise<void> }>;
}

export const realSenses: Senses = {
  exec: async () => Promise.reject(new Error("set by the companion")),
  readBytes: async (path) => new Uint8Array(await readFile(path)),
  entries: async (path) =>
    Promise.all(
      (await readdir(path, { withFileTypes: true })).slice(0, 400).map(async (entry) => {
        const info = await stat(join(path, entry.name)).catch(() => null);
        return { name: entry.name, dir: entry.isDirectory(), size: info?.size ?? 0, modified: info?.mtime.toISOString() ?? "" };
      }),
    ),
  scratch: async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-"));
    return { dir, done: () => rm(dir, { recursive: true, force: true }) };
  },
};

export class SenseRefused extends Error {}

/** Never pictured or read: password managers, keychains, private browsing. */
const PRIVATE_APPS = /^(1Password.*|Keychain Access|Passwords|Bitwarden|Dashlane|LastPass|KeePass.*|Enpass|Proton Pass)$/i;
const PRIVATE_TITLES = /(incognito|private browsing|inprivate|password)/i;

const text = (args: Record<string, unknown>, key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
const cap = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}\n… (${value.length - max} more characters)` : value);
const desktop = (senses: Senses, args: readonly string[]) => senses.exec("agent-desktop", ["--session", "eve-companion", ...args], { timeoutMs: 20_000 });

/** The app in front, by name (lsappinfo needs no permission). */
async function frontApp(senses: Senses): Promise<string> {
  const front = (await senses.exec("/usr/bin/lsappinfo", ["front"], { timeoutMs: 5_000 })).stdout.trim();
  const info = (await senses.exec("/usr/bin/lsappinfo", ["info", "-only", "name", front], { timeoutMs: 5_000 })).stdout;
  return /"([^"]+)"/.exec(info)?.[1] ?? /"LSDisplayName"="([^"]+)"/.exec(info)?.[1] ?? "";
}

/** What the owner turns on, once, so eve can see windows (it never turns it on itself). */
export const NEEDS_ACCESSIBILITY = `eve's companion needs Accessibility permission to see windows. On the Mac: System Settings, Privacy & Security, Accessibility, then add ${process.execPath} and switch it on. Until then eve can still name the app in front, find and read files, and read the clipboard.`;

type Window = { id: string; title: string; focused: boolean };
async function windowsOf(senses: Senses, app: string): Promise<Window[]> {
  const listed = await desktop(senses, ["list-windows", "--app", app]);
  if (listed.stdout.includes("PERM_DENIED") || /Accessibility permission/i.test(listed.stdout + listed.stderr)) throw new SenseRefused(NEEDS_ACCESSIBILITY);
  try {
    const data = (JSON.parse(listed.stdout) as { data?: unknown }).data;
    return Array.isArray(data) ? data.filter((w) => typeof w?.id === "string").map((w) => ({ id: w.id, title: String(w.title ?? ""), focused: w.is_focused === true })) : [];
  } catch {
    return [];
  }
}

const isPrivate = (app: string, title: string) => PRIVATE_APPS.test(app.trim()) || PRIVATE_TITLES.test(title);

/** Folders eve may read on this Mac: home when it is open, else what the allowlist names. */
const roots = (list: Allowlist) => (list.open ? [process.env.HOME ?? ""] : [...list.writeFolders, ...(list.readFolders ?? [])]).filter(isAbsolute);

function readable(list: Allowlist, path: string): void {
  if (!isAbsolute(path)) throw new SenseRefused("A file needs an absolute path.");
  if (!within(path, roots(list))) throw new SenseRefused(`${path} is outside the folders this Mac lets eve read.`);
  if (touchesSecrets([path])) throw new SenseRefused(`${path} holds keys or passwords; eve does not read it.`);
}

const SKIP_PATH = /\/(\.[^/]+|Library|node_modules)\//;
const TEXT_KINDS = new Set([".docx", ".doc", ".rtf", ".rtfd", ".odt", ".pages", ".html", ".webarchive"]);
const IMAGE_KINDS = new Set([".png", ".jpg", ".jpeg", ".heic", ".gif", ".tiff", ".webp"]);

/** A picture made small enough for a model: JPEG, its longer side at most 1280 px. */
async function shrunk(senses: Senses, from: string, dir: string): Promise<string> {
  const out = join(dir, "small.jpg");
  const made = await senses.exec("/usr/bin/sips", ["-Z", "1280", "-s", "format", "jpeg", "-s", "formatOptions", "70", from, "--out", out], { timeoutMs: 20_000 });
  if (made.code !== 0) throw new Error(cap(made.stderr || made.stdout, 400));
  return Buffer.from(await senses.readBytes(out)).toString("base64");
}

/** Runs a read-only call, or returns undefined for a tool that is not one of these. */
export async function runSense(list: Allowlist, tool: string, args: Record<string, unknown>, senses: Senses): Promise<unknown> {
  switch (tool) {
    case "context": {
      const app = await frontApp(senses);
      let windows: Window[] = [];
      try {
        windows = app === "" ? [] : await windowsOf(senses, app);
      } catch (error) {
        if (error instanceof SenseRefused) return { frontApp: app, window: "", otherWindows: [], cannotSeeWindows: error.message };
        throw error;
      }
      const front = windows.find((w) => w.focused) ?? windows[0];
      const hidden = isPrivate(app, front?.title ?? "");
      return { frontApp: app, window: hidden ? "(private)" : (front?.title ?? ""), otherWindows: hidden ? [] : windows.filter((w) => w !== front).map((w) => w.title).slice(0, 10) };
    }
    case "shot": {
      const app = text(args, "app") || (await frontApp(senses));
      const windows = await windowsOf(senses, app);
      const wanted = text(args, "window").toLowerCase();
      const pick = windows.find((w) => wanted !== "" && w.title.toLowerCase().includes(wanted)) ?? windows.find((w) => w.focused) ?? windows[0];
      if (pick === undefined) throw new SenseRefused(`${app || "That app"} has no window to see.`);
      if (isPrivate(app, pick.title)) throw new SenseRefused(`${app} is private (passwords or private browsing); eve does not take pictures of it.`);
      const work = await senses.scratch();
      try {
        const raw = join(work.dir, "shot.png");
        const out = await desktop(senses, ["screenshot", "--window-id", pick.id, raw]);
        if (out.stdout.includes("PERM_DENIED")) throw new SenseRefused(/screen/i.test(out.stdout) ? NEEDS_ACCESSIBILITY.replace("Accessibility permission to see windows", "Screen Recording permission to take a picture").replace("Accessibility, then", "Screen & System Audio Recording, then") : NEEDS_ACCESSIBILITY);
        if (out.code !== 0) throw new Error(cap(out.stderr || out.stdout, 600));
        return { app, window: pick.title, mediaType: "image/jpeg", base64: await shrunk(senses, raw, work.dir) };
      } finally {
        await work.done();
      }
    }
    case "files": {
      const action = text(args, "action");
      if (action === "search") {
        const query = text(args, "query").trim();
        if (query === "") throw new SenseRefused("Say what to look for.");
        const where = text(args, "folder") ? [text(args, "folder")] : roots(list);
        for (const folder of where) if (!within(folder, roots(list))) throw new SenseRefused(`${folder} is outside the folders this Mac lets eve read.`);
        const found: string[] = [];
        for (const folder of where) {
          // By name first, then by what is inside: Spotlight's index answers in milliseconds.
          for (const how of [["-name", query], [query]]) {
            const out = await senses.exec("/usr/bin/mdfind", ["-onlyin", folder, ...how], { timeoutMs: 10_000 });
            for (const path of out.stdout.split("\n")) if (path !== "" && !SKIP_PATH.test(path) && !touchesSecrets([path]) && !found.includes(path)) found.push(path);
            if (found.length >= 25) break;
          }
        }
        return { query, files: found.slice(0, 25) };
      }
      const path = text(args, "path");
      readable(list, path);
      if (action === "list") {
        const entries = (await senses.entries(path)).filter((entry) => !entry.name.startsWith(".")).sort((a, b) => b.modified.localeCompare(a.modified));
        return { folder: path, entries: entries.slice(0, 200), ...(entries.length > 200 ? { more: entries.length - 200 } : {}) };
      }
      if (action === "read") {
        const kind = extname(path).toLowerCase();
        if (IMAGE_KINDS.has(kind)) {
          const work = await senses.scratch();
          try {
            return { file: path, mediaType: "image/jpeg", base64: await shrunk(senses, path, work.dir) };
          } finally {
            await work.done();
          }
        }
        if (TEXT_KINDS.has(kind)) {
          const out = await senses.exec("/usr/bin/textutil", ["-convert", "txt", "-stdout", path], { timeoutMs: 20_000 });
          if (out.code !== 0) throw new Error(cap(out.stderr || out.stdout, 400));
          return { file: path, text: cap(out.stdout, 30_000) };
        }
        if (kind === ".pdf") throw new SenseRefused(`${basename(path)} is a PDF; its text cannot be read here yet. Its name, folder and size are in a list of its folder.`);
        const bytes = await senses.readBytes(path);
        if (bytes.subarray(0, 8000).includes(0)) throw new SenseRefused(`${basename(path)} is not text.`);
        return { file: path, text: cap(Buffer.from(bytes).toString("utf8"), 30_000) };
      }
      throw new SenseRefused(`"${action}" is not something eve does with files.`);
    }
    case "clipboard": {
      const out = await senses.exec("/usr/bin/pbpaste", [], { timeoutMs: 5_000 });
      const said = out.stdout;
      // A key or a password copied a moment ago is not sent anywhere.
      if (/(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xox[bp]-|BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{16})/.test(said)) return { clipboard: "(it looks like a key or a password, so eve does not read it)" };
      return { clipboard: cap(said, 10_000) };
    }
    default:
      return undefined;
  }
}
