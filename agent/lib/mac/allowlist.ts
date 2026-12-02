import { posix } from "node:path";

/**
 * What a paired Mac lets a Bot do (plan M2.3). The companion enforces it from
 * a root-owned file the companion's user cannot change; the hub checks the
 * copy the companion advertises, only so an unlisted action is refused before
 * anyone is asked to approve it. Everything not listed is refused.
 */
export interface Allowlist {
  /** Apps by name or bundle id, compared case-insensitively. */
  readonly apps: readonly string[];
  /** Web hosts: `example.com` exactly, or `*.example.com` for its subdomains (not the apex). */
  readonly hosts: readonly string[];
  /** Commands as exact argv prefixes: `["git", "status"]` allows `git status --short`, never `git push`. */
  readonly commands: readonly (readonly string[])[];
  /** Absolute folders a Bot may write under. */
  readonly writeFolders: readonly string[];
}

export type MacRequest =
  | { readonly kind: "app"; readonly name: string }
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "command"; readonly argv: readonly string[] }
  /** `realPath` is the path with symlinks resolved, which the companion supplies (fs.realpath) before asking. */
  | { readonly kind: "write"; readonly path: string; readonly realPath?: string };

export type Verdict = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const OK: Verdict = { ok: true };
const no = (reason: string): Verdict => ({ ok: false, reason });
/** APFS is case-insensitive by default and stores names normalised: compare the same way. */
const fold = (value: string) => value.normalize("NFC").toLowerCase();

function within(path: string, folders: readonly string[]): boolean {
  if (!path.startsWith("/") || path.includes("\0")) return false;
  const clean = fold(posix.normalize(path));
  return folders.some((folder) => {
    const root = fold(posix.normalize(folder)).replace(/\/+$/, "");
    return root !== "" && (clean === root || clean.startsWith(`${root}/`));
  });
}

export function allowed(list: Allowlist, request: MacRequest): Verdict {
  switch (request.kind) {
    case "app":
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
      const ok = list.hosts.some((rule) => {
        const r = rule.toLowerCase();
        return r.startsWith("*.") ? host.endsWith(r.slice(1)) && host !== r.slice(2) : host === r;
      });
      return ok ? OK : no(`${host} is not on this Mac's allowlist.`);
    }
    case "command": {
      const argv = request.argv;
      if (argv.length === 0 || argv.some((part) => part.includes("\0"))) return no("That is not a command.");
      const ok = list.commands.some((prefix) => prefix.length > 0 && prefix.length <= argv.length && prefix.every((part, i) => part === argv[i]));
      return ok ? OK : no(`"${argv.slice(0, 3).join(" ")}" is not on this Mac's allowlist of commands.`);
    }
    case "write":
      if (!within(request.path, list.writeFolders)) return no(`Writing ${request.path} is outside the folders this Mac allows.`);
      if (request.realPath !== undefined && !within(request.realPath, list.writeFolders)) return no(`${request.path} leads outside the allowed folders (through a link).`);
      return OK;
  }
}
