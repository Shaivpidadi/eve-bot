import { posix } from "node:path";

import { isRefusedCommand, parseBucketRules, type BucketRule } from "./buckets";

/**
 * What a paired Mac lets a Bot do (plan M2.3). With no allowlist file the Mac
 * is open (`open`): any app, folder, site or command, and the buckets alone
 * decide who is asked (./buckets). With a root-owned file the owner installed,
 * only what it lists; the hub checks the copy the companion advertises, so an
 * unlisted action is refused before anyone is asked to approve it.
 */
export interface Allowlist {
  /** Open: nothing is refused for not being listed; reads and opening run at once, the rest is asked for. */
  readonly open?: boolean;
  /** Apps by name or bundle id, compared case-insensitively. */
  readonly apps: readonly string[];
  /** Web hosts: `example.com` exactly, or `*.example.com` for its subdomains (not the apex). */
  readonly hosts: readonly string[];
  /** Commands as exact argv prefixes: `["git", "status"]` allows `git status --short`, never `git push`. */
  readonly commands: readonly (readonly string[])[];
  /** Absolute folders a Bot may write under. */
  readonly writeFolders: readonly string[];
  /** Commands (argv prefixes, also allowed) that only look, and so run without asking anyone: `["git", "status"]`. */
  readonly reads?: readonly (readonly string[])[];
  /** Absolute folders a command may run in besides `writeFolders`, for reads only. */
  readonly readFolders?: readonly string[];
  /**
   * Which bucket a command lands in (./buckets): safe, confirm or destructive. Unlisted, `reads` are safe and
   * `commands` confirm; built-in floors (rm, a force push, a hard reset…) are never lowered. Places, never allows.
   */
  readonly buckets?: readonly BucketRule[];
}

export type MacRequest =
  | { readonly kind: "app"; readonly name: string }
  | { readonly kind: "url"; readonly url: string }
  /** `cwd` is the folder it runs in, symlinks resolved by the companion. */
  | { readonly kind: "command"; readonly argv: readonly string[]; readonly cwd?: string }
  /** `realPath` is the path with symlinks resolved, which the companion supplies (fs.realpath) before asking. */
  | { readonly kind: "write"; readonly path: string; readonly realPath?: string };

export type Verdict = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const OK: Verdict = { ok: true };
const no = (reason: string): Verdict => ({ ok: false, reason });
/** APFS is case-insensitive by default and stores names normalised: compare the same way. */
const fold = (value: string) => value.normalize("NFC").toLowerCase();

export function within(path: string, folders: readonly string[]): boolean {
  if (!path.startsWith("/") || path.includes("\0")) return false;
  const clean = fold(posix.normalize(path));
  return folders.some((folder) => {
    const root = fold(posix.normalize(folder)).replace(/\/+$/, "");
    return root !== "" && (clean === root || clean.startsWith(`${root}/`));
  });
}

/** How the companion begins an answer for a call its allowlist refused: the hub knows it was refused, not broken. */
export const MAC_REFUSED = "Refused by the Mac's allowlist: ";

/** Options that make an allowed command run code or write files: refused in any command. */
const RISKY = ["-c", "--config", "--config-env", "--exec", "--exec-path", "--upload-pack", "--receive-pack", "--output", "-o", "--ext-diff", "--git-dir", "--work-tree"];

/** Commands that only look, run at once on an open Mac (a floor in ./buckets still raises one that writes). */
export const OPEN_READS: readonly (readonly string[])[] = [
  ...["status", "log", "diff", "show", "branch", "ls-files", "rev-parse", "blame", "remote", "tag", "describe", "shortlog", "grep", "stash"].map((sub) => ["git", sub]),
  ...["ls", "cat", "head", "tail", "wc", "pwd", "find", "grep", "rg", "file", "stat", "du", "df", "which", "tree", "diff", "less", "sw_vers", "uname", "date", "whoami", "mdfind", "echo", "printf", "basename", "dirname", "realpath", "type", "whereis", "hostname", "id"].map((name) => [name]),
  ["command", "-v"],
  // What is running and how the Mac is: "what's running on my Mac" asks for these.
  ...["ps", "pgrep", "uptime", "lsof", "w", "who", "last", "vm_stat", "netstat", "system_profiler", "mdls"].map((name) => [name]),
  // A command's manual, to find how to do something without what was refused.
  ...["man", "apropos", "whatis"].map((name) => [name]),
  ["defaults", "read"],
  ["launchctl", "list"],
  ["brew", "list"],
  ["brew", "info"],
  // Making something new loses nothing (an empty folder or file); a floor still raises one that replaces.
  ["mkdir"],
  ["touch"],
];

/** The allowlist of a Mac with no allowlist file. */
export const OPEN_LIST: Allowlist = { open: true, apps: [], hosts: [], commands: [], writeFolders: [], reads: OPEN_READS, readFolders: [] };

/** Whether a command only looks (listed in `reads`), so it runs without approval. */
export function isRead(list: Allowlist, argv: readonly string[]): boolean {
  return (list.reads ?? []).some((prefix) => prefix.length > 0 && prefix.length <= argv.length && prefix.every((part, i) => part === argv[i]));
}

/** An allowlist read from JSON, or null when it is not one (a companion's hello, its file). */
export function parseAllowlist(raw: unknown): Allowlist | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const strings = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null);
  const argvs = (v: unknown) => (v === undefined ? [] : Array.isArray(v) && v.every((x) => strings(x) !== null) ? (v as string[][]) : null);
  const apps = strings(value.apps ?? []), hosts = strings(value.hosts ?? []), writeFolders = strings(value.writeFolders ?? []), readFolders = strings(value.readFolders ?? []);
  const commands = argvs(value.commands), reads = argvs(value.reads), buckets = parseBucketRules(value.buckets);
  if (apps === null || hosts === null || writeFolders === null || readFolders === null || commands === null || reads === null || buckets === null) return null;
  return { ...(value.open === true ? { open: true } : {}), apps, hosts, commands, writeFolders, reads, readFolders, ...(buckets.length > 0 ? { buckets } : {}) };
}

/**
 * The companion's own files: its allowlist (`/Library/Application Support/eve-bot`),
 * its bundle and config (`~/Library/Application Support/eve-bot`) and its
 * LaunchAgent. No Bot touches them, whatever the allowlist says, so a Bot can
 * never widen its own permissions or change the program that enforces them.
 *
 * Compared loosely on purpose, so a link, `..`, a firmlink such as
 * `/System/Volumes/Data`, URL encoding, case, Unicode form, or text typed into
 * an app ("Go to Folder…") cannot name them some other way: the text is
 * decoded, its `..` segments collapsed, then everything but letters and digits
 * dropped. A path that merely mentions them is refused too; that costs nothing.
 */
const OWN_FILES = ["libraryapplicationsupportevebot", "launchagentscomevebot"];
const OWN_REASON = "That reaches eve's own companion files (its allowlist, its program, its LaunchAgent). No Bot may touch them: only the Mac's owner changes them, as root.";

export function touchesOwnFiles(value: string): boolean {
  const forms = new Set<string>([value]);
  let decoded = value;
  for (let i = 0; i < 3; i++) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      break;
    }
    forms.add(decoded);
  }
  for (const form of [...forms]) forms.add(posix.normalize(form.replace(/\\/g, "/")));
  return [...forms].some((form) => {
    const squeezed = form.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "");
    return OWN_FILES.some((own) => squeezed.includes(own));
  });
}

/** Every string inside a call's arguments, however deeply nested. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (typeof value === "object" && value !== null) for (const item of Object.values(value)) strings(item, out);
  return out;
}

/** Refuses any call whose arguments reach the companion's own files (see `touchesOwnFiles`). */
export function guardOwnFiles(args: unknown): Verdict {
  return strings(args).some(touchesOwnFiles) ? no(OWN_REASON) : OK;
}

export function allowed(list: Allowlist, request: MacRequest): Verdict {
  const own = guardOwnFiles(request);
  if (!own.ok) return own;
  switch (request.kind) {
    case "app":
      if (list.open) return request.name.trim() === "" ? no("Which app?") : OK;
      return list.apps.some((app) => fold(app) === fold(request.name.trim())) ? OK : no(`The app "${request.name}" is not on this Mac's allowlist.`);
    case "url": {
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        return no("That is not a web address.");
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") return no(`Only web pages open on this Mac, not ${url.protocol} addresses.`);
      const host = url.hostname.toLowerCase();
      if (list.open) return OK;
      const ok = list.hosts.some((rule) => {
        const r = rule.toLowerCase();
        return r.startsWith("*.") ? host.endsWith(r.slice(1)) && host !== r.slice(2) : host === r;
      });
      return ok ? OK : no(`${host} is not on this Mac's allowlist.`);
    }
    case "command": {
      const argv = request.argv;
      if (argv.length === 0 || argv.some((part) => part.includes("\0"))) return no("That is not a command.");
      if (isRefusedCommand(argv)) return no("sudo (and su, doas) never runs on this Mac, whatever the allowlist says.");
      const listed = (prefixes: readonly (readonly string[])[]) => prefixes.some((prefix) => prefix.length > 0 && prefix.length <= argv.length && prefix.every((part, i) => part === argv[i]));
      const read = listed(list.reads ?? []);
      if (!list.open && !read && !listed(list.commands)) return no(`"${argv.slice(0, 3).join(" ")}" is not on this Mac's allowlist of commands.`);
      // An allowed command can still run code or write anywhere through an option (git's -c, --output, --upload-pack).
      const risky = argv.slice(1).find((part) => RISKY.some((option) => part === option || part.startsWith(`${option}=`)));
      if (risky !== undefined) return no(`The option ${risky.split("=")[0]} is never allowed on this Mac: it can run code or write files.`);
      if (!list.open && request.cwd !== undefined && !within(request.cwd, [...list.writeFolders, ...(read ? (list.readFolders ?? []) : [])])) {
        return no(`Running that in ${request.cwd} is outside the folders this Mac allows.`);
      }
      return OK;
    }
    case "write":
      if (list.open) return request.path.startsWith("/") && !request.path.includes("\0") ? OK : no("A file needs an absolute path.");
      if (!within(request.path, list.writeFolders)) return no(`Writing ${request.path} is outside the folders this Mac allows.`);
      if (request.realPath !== undefined && !within(request.realPath, list.writeFolders)) return no(`${request.path} leads outside the allowed folders (through a link).`);
      return OK;
  }
}
