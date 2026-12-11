import { posix } from "node:path";

import { allowed, type Allowlist } from "./allowlist";
import { baseName, classifyCall, classifyCommand, isRefusedCommand, labelled, phraseOf, type Bucket, type Classified } from "./buckets";

/**
 * What a Mac action would actually do right now (docs/mac.md, "What it would
 * do, checked first"). The static floors in ./buckets judge a command by its
 * shape; a probe looks at the repository and the files on the Mac, only
 * looking, and says what it would do: a push with nothing to send is a no-op,
 * one that sends commits is destructive; `git checkout name` only switches
 * branch unless a file of that name has uncommitted changes; `rm`, `mv` and
 * `cp` are destructive only when something is there to delete or overwrite.
 *
 * The companion runs probes (it has the files); the hub asks it before a card
 * and the companion asks again right before it runs. Each probe returns an
 * `effect`, a fingerprint of what it found: if it differs at run time from
 * what was approved, nothing runs and the person is asked again. A probe that
 * fails or cannot tell gives the stricter bucket.
 */

/** What a probe may use on the Mac: reads only. The companion's implementation refuses anything else. */
export interface Inspect {
  /** git's read-only commands (`isReadOnlyGit`), with no hooks, fsmonitor or locks; `cwd` is an absolute folder. */
  git(cwd: string, args: readonly string[]): Promise<{ code: number; stdout: string }>;
  /** What is at a path; a link is reported as a link, not followed. */
  kind(path: string): Promise<"missing" | "file" | "dir" | "link" | "other">;
  /** A fingerprint of a file's content. */
  fingerprint(path: string): Promise<string>;
  /** A folder with links resolved; null when it does not exist. */
  realpath(path: string): Promise<string | null>;
  /** agent-browser and agent-desktop, `get …` only. */
  browser(args: readonly string[]): Promise<{ code: number; stdout: string }>;
  desktop(args: readonly string[]): Promise<{ code: number; stdout: string }>;
}

/** What a probe found. `noop`: it would change nothing, so it never runs. `soft`: the allowlist's `buckets` may place it lower, as the floor it replaces could be. */
export interface Probed extends Classified {
  readonly soft?: boolean;
}

/** Raised by a probe that cannot tell: the call lands in the stricter bucket. */
export class Unclear extends Error {}

const READ_GIT = new Set(["rev-parse", "rev-list", "status", "ls-files", "for-each-ref", "show-ref", "config", "symbolic-ref"]);

/** Whether git arguments only read: the subcommands a probe uses, and of `config` and `symbolic-ref` only their reading forms. */
export function isReadOnlyGit(args: readonly string[]): boolean {
  const [sub = "", ...rest] = args;
  if (!READ_GIT.has(sub)) return false;
  if (rest.some((arg) => /^--(output|exec|upload-pack|receive-pack|config-env)/.test(arg) || arg === "-c" || arg === "-o")) return false;
  if (sub === "config") return (rest[0] === "--get" || rest[0] === "--get-all") && rest.length === 2;
  if (sub === "symbolic-ref") return rest.every((arg) => arg === "-q" || arg === "--short" || arg === "HEAD");
  return true;
}

const argvOf = (args: Record<string, unknown>) => (Array.isArray(args.argv) ? args.argv.map(String) : []);
const text = (args: Record<string, unknown>, key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");

const PUSH_FLAGS = new Set(["-u", "--set-upstream", "-q", "--quiet", "-v", "--verbose"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** The shapes of a command a probe can read; null for the rest, which keep their static floor. */
function commandShape(argv: readonly string[]): "push" | "checkout" | "rm" | "mv" | "cp" | null {
  const name = baseName(argv[0] ?? "");
  if (name === "git") {
    const rest = argv.slice(2);
    const flags = rest.filter((arg) => arg.startsWith("-"));
    const named = rest.filter((arg) => !arg.startsWith("-"));
    if (argv[1] === "push") {
      // Force, delete, mirror, all, tags and the like stay destructive whatever is found.
      if (!flags.every((flag) => PUSH_FLAGS.has(flag)) || named.length > 2) return null;
      if (named[0] !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(named[0])) return null;   // a remote by name, not a URL
      const spec = named[1];
      if (spec !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._/-]*(:[A-Za-z0-9][A-Za-z0-9._/-]*)?$/.test(spec)) return null;   // no +force, :delete or globs
      return "push";
    }
    if (argv[1] === "checkout") return flags.every((flag) => flag === "-q" || flag === "--quiet") && named.length === 1 && NAME.test(named[0]!) && !named[0]!.includes("..") ? "checkout" : null;
    return null;
  }
  const split = (allowedFlags: RegExp) => {
    const end = argv.indexOf("--");
    const before = argv.slice(1, end === -1 ? undefined : end);
    const after = end === -1 ? [] : argv.slice(end + 1);
    if (!before.filter((arg) => arg.startsWith("-")).every((arg) => allowedFlags.test(arg))) return null;
    // macOS stops reading options at the first path: `rm a -rf` also deletes a file named -rf. Options first, or the floor stands.
    const first = before.findIndex((arg) => !arg.startsWith("-"));
    if (first !== -1 && before.slice(first).some((arg) => arg.startsWith("-"))) return null;
    return [...before.filter((arg) => !arg.startsWith("-")), ...after];
  };
  if (name === "rm") return (split(/^-[fiRrvdP]+$/)?.length ?? 0) >= 1 ? "rm" : null;
  if (name === "mv") return (split(/^-[fivn]+$/)?.length ?? 0) >= 2 ? "mv" : null;
  if (name === "cp") return (split(/^-[fivnpRra]+$/)?.length ?? 0) >= 2 ? "cp" : null;
  return null;
}

/** The paths a file command names, after its options. */
function operands(argv: readonly string[]): string[] {
  const end = argv.indexOf("--");
  const before = argv.slice(1, end === -1 ? undefined : end).filter((arg) => !arg.startsWith("-"));
  return [...before, ...(end === -1 ? [] : argv.slice(end + 1))];
}

/** Whether the hub should ask the Mac what a call would do before making its card. */
export function probeable(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "write") return text(args, "path").startsWith("/");
  if (tool === "browse") return text(args, "action") === "click";
  if (tool === "do") return text(args, "action") === "click" || text(args, "action") === "toggle";
  return tool === "run" && commandShape(argvOf(args)) !== null;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const list3 = (items: readonly string[]) => (items.length <= 3 ? items.join(", ") : `${items.slice(0, 3).join(", ")} and ${items.length - 3} more`);

async function gitOut(io: Inspect, cwd: string, args: string[]): Promise<string | null> {
  const out = await io.git(cwd, args);
  return out.code === 0 ? out.stdout.trim() : null;
}

/** git push: how many commits it would send, counted against what this Mac last fetched of the remote. */
async function probePush(io: Inspect, cwd: string, argv: readonly string[]): Promise<Probed | null> {
  const named = argv.slice(2).filter((arg) => !arg.startsWith("-"));
  const git = (...args: string[]) => gitOut(io, cwd, args);
  // Settings that make a push send more than the one branch: then the shape's floor stands.
  if ((await git("config", "--get", "push.followTags")) === "true") return null;
  const submodules = await git("config", "--get", "push.recurseSubmodules");
  if (submodules !== null && submodules !== "no" && submodules !== "check") return null;
  const branch = await git("symbolic-ref", "-q", "--short", "HEAD");
  let remote: string, src: string, dst: string;
  if (named.length < 2) {
    const mode = (await git("config", "--get", "push.default")) ?? "simple";
    if (mode !== "simple" && mode !== "current") return null;
    if (branch === null) throw new Unclear("HEAD is not on a branch");
    src = branch;
    if (named.length === 0) {
      const pushRef = await git("for-each-ref", "--format=%(push)", `refs/heads/${branch}`);
      const pushRemote = await git("for-each-ref", "--format=%(push:remotename)", `refs/heads/${branch}`);
      if (!pushRef || !pushRemote || !pushRef.startsWith(`refs/remotes/${pushRemote}/`)) {
        return { bucket: 3, soft: true, why: `${branch} has no upstream, so the push would make a new branch on a remote`, phrase: phraseOf("push", branch), effect: `push new ? ${branch}` };
      }
      remote = pushRemote;
      dst = pushRef.slice(`refs/remotes/${pushRemote}/`.length);
    } else {
      remote = named[0]!;
      dst = branch;
    }
  } else {
    remote = named[0]!;
    const [from, to = from] = named[1]!.split(":") as [string, string?];
    src = from === "HEAD" ? (branch ?? "") : from;
    dst = (to === "HEAD" ? (branch ?? "") : to!).replace(/^refs\/heads\//, "");
    if (src === "" || dst === "" || dst.startsWith("refs/")) throw new Unclear("what it would push is not a branch");
    if ((await git("rev-parse", "--verify", "-q", `refs/heads/${src}`)) === null) return null;   // a tag or a commit: the floor stands
  }
  if ((await git("config", "--get", `remote.${remote}.url`)) === null) throw new Unclear(`there is no remote called ${remote}`);
  if ((await git("config", "--get", `remote.${remote}.mirror`)) === "true") return null;
  if (named.length < 2 && (await git("config", "--get", `remote.${remote}.push`)) !== null) return null;
  const srcSha = await git("rev-parse", "--verify", "-q", `refs/heads/${src}^{commit}`);
  if (srcSha === null) throw new Unclear(`${src} is not a branch here`);
  const dstSha = await git("rev-parse", "--verify", "-q", `refs/remotes/${remote}/${dst}^{commit}`);
  if (dstSha === null) {
    return { bucket: 3, soft: true, why: `${remote} has no branch ${dst} as this Mac last fetched it, so the push would make one and send ${src}'s commits`, phrase: phraseOf("push", dst), effect: `push new ${remote}/${dst} ${srcSha}` };
  }
  const counted = await git("rev-list", "--count", `${dstSha}..${srcSha}`);
  const count = counted !== null && /^\d+$/.test(counted) ? Number(counted) : NaN;
  if (!Number.isInteger(count)) throw new Unclear("could not count the commits to send");
  const effect = `push ${remote}/${dst} ${dstSha}..${srcSha} ${count}`;
  if (count === 0) return { bucket: 1, noop: true, why: `nothing to send: ${remote}/${dst} already has every commit of ${src}, as this Mac last fetched it, so it is not run`, effect };
  return { bucket: 3, soft: true, why: `it sends ${plural(count, "commit")} to ${remote}/${dst}`, phrase: phraseOf("push", dst), effect };
}

/** git checkout <name>: destructive only when it would throw away uncommitted changes to a file of that name. */
async function probeCheckout(io: Inspect, cwd: string, argv: readonly string[]): Promise<Probed> {
  const name = argv.slice(2).find((arg) => !arg.startsWith("-"))!;
  const status = await io.git(cwd, ["status", "--porcelain=v1", "--untracked-files=no", "--", name]);
  if (status.code !== 0) throw new Unclear("git status failed");
  const changed = status.stdout.split("\n").map((line) => line.slice(3).trim()).filter(Boolean).sort();
  if (changed.length > 0) {
    const root = await gitOut(io, cwd, ["rev-parse", "--show-toplevel"]);
    if (root === null) throw new Unclear("could not find the repository");
    const prints = await Promise.all(changed.map((file) => io.fingerprint(posix.join(root, file)).catch(() => "?")));
    return {
      bucket: 3,
      why: `it would throw away uncommitted changes to ${list3(changed)}`,
      phrase: phraseOf("checkout", name),
      effect: `checkout discard ${changed.map((file, i) => `${file}@${prints[i]}`).join(" ")}`,
    };
  }
  const sha = await gitOut(io, cwd, ["rev-parse", "--verify", "-q", `${name}^{commit}`]);
  const tracking = sha === null ? await gitOut(io, cwd, ["for-each-ref", "--format=%(objectname)", `refs/remotes/*/${name}`]) : null;
  if (sha !== null || (tracking !== null && tracking !== "" && !tracking.includes("\n"))) {
    return { bucket: 2, why: `it only switches to ${name}: nothing of that name has uncommitted changes`, effect: `checkout switch ${name} ${sha ?? tracking}` };
  }
  return { bucket: 2, why: `${name} has no uncommitted changes, so nothing is thrown away`, effect: `checkout clean ${name}` };
}

/** A path as the command would see it, and whether it lies inside the folders the Mac allows changes in. */
async function place(io: Inspect, list: Allowlist, cwd: string, path: string): Promise<{ path: string; inside: boolean }> {
  const lexical = posix.resolve(cwd, path);
  const folder = await io.realpath(posix.dirname(lexical));
  if (folder === null) throw new Unclear(`${posix.dirname(lexical)} does not exist`);
  const real = posix.join(folder, posix.basename(lexical));
  return { path: real, inside: allowed(list, { kind: "write", path: real }).ok };
}

/** rm, mv and cp: destructive only when they would delete or overwrite something that is there. */
async function probeFiles(io: Inspect, list: Allowlist, cwd: string, argv: readonly string[], verb: "rm" | "mv" | "cp"): Promise<Probed | null> {
  const paths = operands(argv);
  let targets: string[];
  if (verb === "rm") {
    targets = paths;
  } else {
    const dst = (await place(io, list, cwd, paths.at(-1)!)).path;
    const dstKind = await io.kind(dst);
    if (dstKind === "link") return { bucket: 3, why: `${baseName(dst)} is a link, and ${verb} would write where it points`, phrase: phraseOf("overwrite", dst), effect: `${verb} link ${dst}` };
    const sources = paths.slice(0, -1);
    // mv takes its sources away from where they are: they too must be where the Mac allows changes.
    if (verb === "mv" && !(await Promise.all(sources.map((source) => place(io, list, cwd, source)))).every((at) => at.inside)) return null;
    if (dstKind === "dir") {
      if (sources.some((source) => source.endsWith("/"))) return null;   // cp -R dir/ copies what is inside: the floor stands
      targets = sources.map((source) => posix.join(dst, baseName(source)));
    } else {
      if (sources.length !== 1) return null;
      targets = [dst];
    }
  }
  const found: { path: string; kind: string; print: string }[] = [];
  for (const target of targets) {
    const at = await place(io, list, cwd, target);
    if (!at.inside) return null;   // outside the folders the Mac allows changes in: the floor stands
    const kind = await io.kind(at.path);
    if (kind === "missing") continue;
    found.push({ path: at.path, kind, print: kind === "file" ? await io.fingerprint(at.path) : kind });
  }
  const names = targets.map((target) => baseName(target));
  if (found.length === 0) {
    return verb === "rm"
      ? { bucket: 2, why: `${list3(names)} ${names.length === 1 ? "does" : "do"} not exist, so nothing is deleted`, effect: `rm none ${targets.join(" ")}` }
      : { bucket: 2, why: `${list3(names)} ${names.length === 1 ? "does" : "do"} not exist yet, so nothing is overwritten`, effect: `${verb} new ${targets.join(" ")}` };
  }
  const there = found.map((entry) => baseName(entry.path));
  const effect = `${verb} ${found.map((entry) => `${entry.path}@${entry.print}`).join(" ")}`;
  return verb === "rm"
    ? { bucket: 3, why: `it deletes ${list3(there)}, which ${there.length === 1 ? "exists" : "exist"}`, phrase: phraseOf("delete", found[0]!.path), effect }
    : { bucket: 3, why: `it overwrites ${list3(there)}, which ${there.length === 1 ? "exists" : "exist"} already`, phrase: phraseOf("overwrite", found[0]!.path), effect };
}

/** A file write: confirm when the file is new, or tracked and unchanged (git brings it back); destructive otherwise. */
async function probeWrite(io: Inspect, list: Allowlist, path: string): Promise<Probed | null> {
  const folder = await io.realpath(posix.dirname(path));
  if (folder === null) throw new Unclear(`${posix.dirname(path)} does not exist`);
  const real = posix.join(folder, posix.basename(path));
  if (!allowed(list, { kind: "write", path, realPath: real }).ok) return null;   // refused when it runs anyway
  const name = posix.basename(path);
  const kind = await io.kind(real);
  if (kind === "missing") return { bucket: 2, why: `${name} is a new file`, effect: `write new ${real}` };
  if (kind !== "file") return { bucket: 3, why: `${name} is ${kind === "link" ? "a link, and the write would go where it points" : "not a plain file"}`, phrase: phraseOf("overwrite", name), effect: `write ${kind} ${real}` };
  const print = await io.fingerprint(real);
  const tracked = await io.git(folder, ["ls-files", "--error-unmatch", "--", name]);
  const status = await io.git(folder, ["status", "--porcelain=v1", "--", name]);
  if (tracked.code === 0 && status.code === 0 && status.stdout.trim() === "") return { bucket: 2, why: `git holds ${name} as it is now, so it can be brought back`, effect: `write tracked ${real}@${print}` };
  return { bucket: 3, why: `it replaces ${name}, which git cannot bring back`, phrase: phraseOf("overwrite", name), effect: `write over ${real}@${print}` };
}

/** Pages that pay, order or close something: a click there is destructive whatever its label. */
const RISKY_PAGE = /\/(checkout|payment|pay|billing|purchase|order|cart|confirm|delete|remove|close-account|cancel)([/?#._-]|$)/i;

/** A click: what it presses, as the page or the app labels it, and where. */
async function probeClick(io: Inspect, list: Allowlist, tool: string, args: Record<string, unknown>): Promise<Probed> {
  const ref = text(args, "ref");
  const unreadable: Probed = { bucket: 3, why: "what it presses could not be read", phrase: phraseOf("click") };
  if (tool === "browse") {
    const [label, type, value, url] = await Promise.all([["get", "text", ref], ["get", "attr", ref, "type"], ["get", "attr", ref, "value"], ["get", "url"]].map((step) => io.browser(step).catch(() => null)));
    if (label === null || label!.code !== 0) return unreadable;
    const shown = [label, value].map((out) => (out?.code === 0 ? out.stdout.trim() : "")).filter(Boolean).join(" ").replace(/\s+/g, " ");
    const at = url?.code === 0 ? url.stdout.trim() : "";
    const effect = `click ${ref} "${shown.slice(0, 80)}" at ${at}`;
    if (at === "" || !allowed(list, { kind: "url", url: at }).ok) return { ...unreadable, why: "the page it is on could not be read, or is not on the allowlist", effect };
    const page = (() => {
      try {
        return new URL(at).pathname;
      } catch {
        return "";
      }
    })();
    const byLabel = labelled(shown) ?? (/\bsubmit\b/i.test(type?.stdout ?? "") ? { bucket: 3 as Bucket, why: "a form's submit button", phrase: phraseOf("submit") } : null);
    if (byLabel !== null) return { ...byLabel, effect };
    if (RISKY_PAGE.test(page)) return { bucket: 3, why: `it clicks "${shown.slice(0, 40) || ref}" on a page that pays, orders or deletes: ${page}`, phrase: phraseOf("submit"), effect };
    return { bucket: 2, why: `it presses "${shown.slice(0, 60) || ref}", which neither sends, pays nor deletes`, effect };
  }
  const [label, title] = await Promise.all([["get", ref], ["get", ref, "--property", "title"]].map((step) => io.desktop(step).catch(() => null)));
  if (label === null || label!.code !== 0) return unreadable;
  const shown = [label, title].map((out) => (out?.code === 0 ? out.stdout.trim() : "")).filter(Boolean).join(" ").replace(/\s+/g, " ");
  const effect = `click ${ref} "${shown.slice(0, 80)}" in ${text(args, "app")}`;
  const byLabel = labelled(shown);
  if (byLabel !== null) return { ...byLabel, effect };
  return { bucket: 2, why: `it presses "${shown.slice(0, 60) || ref}", which neither sends nor deletes`, effect };
}

/**
 * What a call would do, found by looking on the Mac; null when there is
 * nothing to look at (its static bucket stands). Throws `Unclear` (or any
 * error) when it cannot tell: the caller falls to the stricter bucket.
 * `cwd` is the command's folder with links resolved.
 */
export async function probeCall(list: Allowlist, tool: string, args: Record<string, unknown>, io: Inspect, cwd?: string): Promise<Probed | null> {
  if (!probeable(tool, args)) return null;
  if (tool === "write") return probeWrite(io, list, text(args, "path"));
  if (tool === "browse" || tool === "do") return probeClick(io, list, tool, args);
  const argv = argvOf(args);
  if (cwd === undefined) throw new Unclear("no folder to look in");
  const shape = commandShape(argv)!;
  if (shape === "push") return probePush(io, cwd, argv);
  if (shape === "checkout") return probeCheckout(io, cwd, argv);
  return probeFiles(io, list, cwd, argv, shape);
}

/** The words that approve a destructive call when its probe could not tell. */
function fallbackPhrase(tool: string, args: Record<string, unknown>) {
  if (tool === "write") return phraseOf("overwrite", text(args, "path"));
  if (tool === "run") {
    const argv = argvOf(args);
    const name = baseName(argv[0] ?? "");
    return name === "rm" ? phraseOf("delete", operands(argv).at(-1)) : name === "mv" || name === "cp" ? phraseOf("overwrite", operands(argv).at(-1)) : phraseOf(`run ${name}`);
  }
  return phraseOf("click");
}

/**
 * A call's bucket from its static classification and what the probe found:
 * `probed` null when there was nothing to probe, an Error when the probe
 * failed or could not tell (then destructive, the stricter bucket). A no-op
 * is safe and never runs; anything else from a probe replaces a command's
 * built-in floor, or raises a write's or a click's bucket.
 */
export function settle(list: Allowlist, tool: string, args: Record<string, unknown>, probed: Probed | null | Error): Classified {
  const base = classifyCall(list, tool, args);
  if (probed === null || (tool === "run" && isRefusedCommand(argvOf(args)))) return base;
  if (probed instanceof Error) return { bucket: 3, why: `the Mac could not check what it would do: ${probed.message.slice(0, 120)}`, phrase: base.phrase ?? fallbackPhrase(tool, args) };
  const effect = probed.effect !== undefined ? { effect: probed.effect } : {};
  if (probed.noop === true && tool === "run") return { bucket: 1, why: probed.why, noop: true, ...effect };
  if (tool === "run") return { ...classifyCommand(list, argvOf(args), { ...probed, noop: false }), ...effect };
  const bucket = Math.max(base.bucket, probed.bucket) as Bucket;
  return { bucket, why: probed.why, ...(bucket === 3 ? { phrase: probed.phrase ?? base.phrase ?? fallbackPhrase(tool, args) } : {}), ...effect };
}
