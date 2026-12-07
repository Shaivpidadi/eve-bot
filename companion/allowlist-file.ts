import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { posix } from "node:path";

import { OPEN_LIST, parseAllowlist, type Allowlist } from "../agent/lib/mac/allowlist";

/**
 * The companion's allowlist file (docs/mac.md), optional: one place only, owned
 * by root, so neither the account the companion runs as nor a Bot acting
 * through it can widen it. With no file the Mac is open (OPEN_LIST) and the
 * buckets alone decide who is asked. A file that is there but wrong (not
 * root's, a link, not an allowlist), or a folder above it that is, and the
 * companion refuses everything and says why. It is checked when the companion
 * starts and again before every call it runs.
 */
export const ALLOWLIST_PATH = "/Library/Application Support/eve-bot/allowlist.json";

const INSTALL = "Until the Mac's owner fixes it (`sudo scripts/install-allowlist.sh <file>`, or removes it as root to leave the Mac open; docs/mac.md), the companion refuses everything.";

export interface Owner {
  readonly uid: number;
  readonly mode: number;
  readonly kind: "file" | "directory" | "link" | "other";
}

/** How the companion looks at the file system; tests give it a fake one. */
export interface FileProbe {
  /** A file or folder, without following a link; null when it is not there. */
  readonly lstat: (path: string) => Owner | null;
  /** Opens the file without following a link and reads it, with the stat of what was opened. */
  readonly read: (path: string) => { owner: Owner; text: string };
  /** Whether it carries an access-control list, which could let another account write it. */
  readonly hasAcl: (path: string) => boolean;
}

const kindOf = (stat: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): Owner["kind"] =>
  stat.isSymbolicLink() ? "link" : stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other";

export const realProbe: FileProbe = {
  lstat: (path) => {
    try {
      const stat = lstatSync(path);
      return { uid: stat.uid, mode: stat.mode, kind: kindOf(stat) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
  read: (path) => {
    // O_NOFOLLOW: a link put in the file's place is refused, not followed. The stat is of what was opened.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      const owner = { uid: stat.uid, mode: stat.mode, kind: kindOf(stat) };
      if (owner.kind !== "file" || stat.size > 256 * 1024) return { owner, text: "" };
      return { owner, text: readFileSync(fd, "utf8") };
    } finally {
      closeSync(fd);
    }
  },
  hasAcl: (path) => {
    // `ls -lde` marks a list with "+" after the mode and prints its entries as " 0: …".
    const out = execFileSync("/bin/ls", ["-lde", path], { encoding: "utf8" });
    return /^\S+\+/.test(out) || /^\s*\d+:\s/m.test(out);
  },
};

export type AllowlistState =
  /** `open`: there is no file, so the Mac is open. */
  | { readonly ok: true; readonly path: string; readonly list: Allowlist; readonly open?: boolean }
  | { readonly ok: false; readonly path: string; readonly reason: string };

/** Root owns it, and nobody else may write it: not its group, not others, not through an ACL. */
function unsafe(path: string, owner: Owner, want: "file" | "directory", probe: FileProbe): string | null {
  if (owner.kind === "link") return `${path} is a link, which could point anywhere.`;
  if (owner.kind !== want) return `${path} is not a ${want}.`;
  if (owner.uid !== 0) return `${path} is owned by uid ${owner.uid}, not root, so this Mac's own account could change it.`;
  if ((owner.mode & 0o022) !== 0) return `${path} can be written by accounts other than root (mode ${(owner.mode & 0o777).toString(8)}).`;
  let acl: boolean;
  try {
    acl = probe.hasAcl(path);
  } catch {
    return `${path}'s access list could not be read.`;
  }
  if (acl) return `${path} has an access-control list, which could let another account write it.`;
  return null;
}

/** The allowlist, or why the companion refuses everything. Never throws. */
export function loadAllowlist(probe: FileProbe = realProbe, path: string = ALLOWLIST_PATH): AllowlistState {
  const refuse = (reason: string): AllowlistState => ({ ok: false, path, reason: `${reason} ${INSTALL}` });
  const open: AllowlistState = { ok: true, path, list: OPEN_LIST, open: true };
  try {
    if (!posix.isAbsolute(path) || posix.normalize(path) !== path) return refuse(`${path} is not a plain absolute path.`);
    // Every folder above it too: whoever can write a folder can swap the file inside it.
    const folders: string[] = [];
    for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
      folders.unshift(dir);
      if (dir === "/") break;
    }
    for (const dir of folders) {
      const owner = probe.lstat(dir);
      // No folder, so no file: open. Only root can make it, under folders root owns (checked above it).
      if (owner === null) return open;
      const why = unsafe(dir, owner, "directory", probe);
      if (why !== null) return refuse(why);
    }
    const before = probe.lstat(path);
    if (before === null) return open;
    if (before.kind === "link") return refuse(`${path} is a link, which could point anywhere.`);
    const { owner, text } = probe.read(path);
    const why = unsafe(path, owner, "file", probe);
    if (why !== null) return refuse(why);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return refuse(`${path} is not valid JSON.`);
    }
    const list = parseAllowlist(raw);
    if (list === null) return refuse(`${path} is not an allowlist (docs/mac.md shows one).`);
    return { ok: true, path, list };
  } catch (error) {
    return refuse(`${path} could not be checked (${error instanceof Error ? error.message : String(error)}).`);
  }
}

/**
 * What the companion tells the hub in its hello: the allowlist, or, when the file is not safe, an empty one
 * (which allows nothing) and why. The hub then refuses every mac_* call with that reason, which the Bots
 * and HQ pass on to the owner, on the charm too.
 */
export const advert = (state: AllowlistState) => (state.ok ? { allowlist: state.list, blocked: null } : { allowlist: {}, blocked: state.reason });
