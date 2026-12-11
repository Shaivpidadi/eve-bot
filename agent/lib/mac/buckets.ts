import type { Allowlist } from "./allowlist";
import type { Probed } from "./probe";

/**
 * How much a Mac action can hurt (docs/mac.md, "Three kinds of action"), decided
 * on the hub before anyone is asked and again by the companion before it runs:
 *
 *   1 safe         looks only: runs at once, no one is asked
 *   2 confirm      a change that can be undone: one tap, or a yes, on the charm
 *   3 destructive  cannot be undone (deletes, overwrites, force pushes, a form
 *                  sent): always asked, the card says so; a tap or a yes approves it
 *
 * Whatever is unknown or unclear lands in the stricter bucket. The allowlist
 * can place commands in buckets (`buckets` rules), but never below the floors
 * built in here, and sudo is refused whatever it says.
 */
export type Bucket = 1 | 2 | 3;
export type BucketName = "safe" | "confirm" | "destructive";
export const BUCKET_NAMES: Record<Bucket, BucketName> = { 1: "safe", 2: "confirm", 3: "destructive" };
const BY_NAME: Record<string, Bucket> = { safe: 1, confirm: 2, destructive: 3 };

/** An allowlist rule: commands starting with `argv` (`*` is any one argument), and, when `args` is given, with one of those arguments after it. */
export interface BucketRule {
  readonly argv: readonly string[];
  readonly args?: readonly string[];
  readonly bucket: BucketName;
}

/** What the person must say for a destructive action: `text` read out, and each group needing one of its words. */
export interface Phrase {
  readonly text: string;
  readonly groups: readonly (readonly string[])[];
}

export interface Classified {
  readonly bucket: Bucket;
  readonly why: string;
  readonly phrase?: Phrase;
  /** What the Mac found it would do (./probe): approved with the card, and checked again before it runs. */
  readonly effect?: string;
  /** It would change nothing (a push with nothing to send): it is never run. */
  readonly noop?: boolean;
}

/** Never run, whatever the allowlist says. */
export const REFUSED_COMMANDS = new Set(["sudo", "su", "doas", "login"]);
export const baseName = (path: string) => path.split("/").filter(Boolean).pop() ?? path;
export const isRefusedCommand = (argv: readonly string[]) => argv.some((part, i) => REFUSED_COMMANDS.has(baseName(part)) && (i === 0 || part === baseName(part)));

const squeeze = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** A file named in a phrase, as a person would say it: `notes/todo.md` is "todo". */
const stem = (path: string) => baseName(path).replace(/\.[^.]+$/, "") || baseName(path);

const VERBS: Record<string, readonly string[]> = {
  delete: ["delete", "remove", "erase", "trash"],
  overwrite: ["overwrite", "replace"],
  submit: ["submit", "send", "pay", "post", "buy", "order", "confirm", "publish"],
};
/** A phrase from a verb ("force push") and, maybe, what it acts on. */
export function phraseOf(verb: string, target?: string): Phrase {
  const words = verb.split(/\s+/).filter(Boolean);
  const groups = words.map((word) => VERBS[word] ?? [word]);
  const named = target ? squeeze(stem(target)) : "";
  return { text: named ? `${verb} ${stem(target!)}` : verb, groups: named ? [...groups, [named]] : groups };
}

const max = (...buckets: Bucket[]) => Math.max(...buckets) as Bucket;

// ---- Commands ----

/** Whether an argument is one of `flags`: exactly, as `--flag=value`, or as a letter inside `-xyz`. */
function hasFlag(args: readonly string[], ...flags: string[]): boolean {
  return args.some((arg) =>
    flags.some((flag) => arg === flag || (flag.startsWith("--") && arg.startsWith(`${flag}=`)) || (/^-[a-zA-Z]$/.test(flag) && /^-[a-zA-Z]{2,}$/.test(arg) && arg.includes(flag[1]!))),
  );
}
const positional = (args: readonly string[]) => args.filter((arg) => !arg.startsWith("-"));
const lastTarget = (args: readonly string[]) => positional(args).at(-1);

interface Floor {
  readonly bucket: Bucket;
  readonly why: string;
  readonly phrase?: Phrase;
  /** A default the owner may lower with a `buckets` rule; a hard floor never moves. */
  readonly soft?: boolean;
}
const hard = (why: string, phrase: Phrase): Floor => ({ bucket: 3, why, phrase });
const write = (why: string): Floor => ({ bucket: 2, why });

const DELETES = new Set(["rm", "rmdir", "unlink", "shred", "srm", "trash", "dd", "truncate", "diskutil", "newfs_apfs", "newfs_hfs", "kill", "killall", "pkill"]);
const OVERWRITES = new Set(["mv", "cp", "rsync", "ditto", "install"]);

function gitFloor(argv: readonly string[]): Floor | null {
  const sub = argv[1] ?? "";
  const rest = argv.slice(2);
  // Options before the subcommand (git -C elsewhere …) make it unclear what runs where.
  if (sub.startsWith("-")) return hard("git with options before its command is unclear", phraseOf(`run git ${argv.slice(1, 3).join(" ")}`));
  const branch = lastTarget(rest);
  switch (sub) {
    case "push": {
      if (hasFlag(rest, "--force", "-f", "--force-with-lease", "--force-if-includes", "--mirror", "--prune") || rest.some((arg) => arg.startsWith("+"))) return hard("a force push rewrites the remote", phraseOf("force push", branch));
      if (hasFlag(rest, "--delete", "-d") || rest.some((arg) => arg.startsWith(":"))) return hard("deletes a branch on the remote", phraseOf("delete remote branch", branch));
      return { ...hard("a push sends commits to the remote, where others may take them", phraseOf("push", branch)), soft: true };
    }
    case "reset":
      return hasFlag(rest, "--hard", "--merge", "--keep") ? hard("a hard reset throws away changes", phraseOf("reset hard")) : write("moves the branch or unstages");
    case "checkout":
      if (hasFlag(rest, "-b") && !hasFlag(rest, "-B", "--force", "-f", "--") && !rest.includes(".")) return write("makes a branch");
      return hard("checkout can throw away changes to files (git switch only changes branch)", phraseOf("checkout", branch));
    case "switch":
      return hasFlag(rest, "-C", "--force-create", "--force", "-f", "--discard-changes") ? hard("throws away changes or resets a branch", phraseOf("switch", branch)) : write("changes branch");
    case "restore":
      return hasFlag(rest, "--staged", "-S") && !hasFlag(rest, "--worktree", "-W") ? write("unstages") : hard("restore throws away changes to files", phraseOf("restore", branch));
    case "clean":
      return hasFlag(rest, "--dry-run", "-n") ? null : hard("deletes untracked files", phraseOf("clean"));
    case "rm":
      return hard("deletes files", phraseOf("delete", branch));
    case "mv":
      return hasFlag(rest, "--force", "-f") ? hard("overwrites a file", phraseOf("overwrite", branch)) : write("moves a file");
    case "stash":
      if (rest[0] === "drop" || rest[0] === "clear") return hard("deletes stashed changes", phraseOf("drop stash"));
      return rest[0] === "list" || rest[0] === "show" ? null : write("stashes changes");
    case "branch": {
      if (hasFlag(rest, "-d", "-D", "--delete", "-M", "-C", "--force", "-f")) return hard("deletes or overwrites a branch", phraseOf("delete branch", branch));
      const listing = hasFlag(rest, "-l", "--list", "-a", "--all", "-r", "--remotes", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--show-current", "-v", "-vv");
      return !listing && (positional(rest).length > 0 || hasFlag(rest, "-m", "-c", "--move", "--copy", "-u", "--set-upstream-to", "--unset-upstream", "--edit-description")) ? write("makes or changes a branch") : null;
    }
    case "tag":
      if (hasFlag(rest, "-d", "--delete", "-f", "--force")) return hard("deletes or moves a tag", phraseOf("delete tag", branch));
      return positional(rest).length > 0 && !hasFlag(rest, "-l", "--list") ? write("makes a tag") : null;
    case "remote":
      if (["remove", "rm", "prune", "set-url"].includes(rest[0] ?? "")) return hard("removes or redirects a remote", phraseOf(`remote ${rest[0]}`));
      return ["add", "rename", "set-head", "set-branches"].includes(rest[0] ?? "") ? write("changes the remotes") : null;
    case "config":
      return rest.length > 0 && rest.every((arg) => ["--get", "--get-all", "--get-regexp", "--list", "-l", "--show-origin", "--show-scope", "--global", "--local"].includes(arg) || !arg.startsWith("-")) && hasFlag(rest, "--get", "--get-all", "--get-regexp", "--list", "-l")
        ? null
        : hard("git config can make later commands run code", phraseOf("change git config"));
    case "reflog":
      return ["expire", "delete"].includes(rest[0] ?? "") ? hard("deletes history git keeps for recovery", phraseOf("expire reflog")) : null;
    case "gc":
    case "prune":
    case "filter-branch":
    case "filter-repo":
      return hard("deletes or rewrites history", phraseOf(sub));
    case "update-ref":
      return hasFlag(rest, "-d") ? hard("deletes a ref", phraseOf("delete ref", branch)) : write("moves a ref");
    case "worktree":
      return ["remove", "prune"].includes(rest[0] ?? "") ? hard("deletes a worktree", phraseOf("remove worktree", branch)) : rest[0] === "list" ? null : write("changes worktrees");
    case "add": case "commit": case "merge": case "rebase": case "cherry-pick": case "revert": case "pull": case "fetch": case "apply": case "am": case "init": case "clone": case "notes": case "submodule":
      return write(`git ${sub} changes the repository`);
    default:
      return null;
  }
}

/** The built-in floor for a command: what it can do whatever list it is on. */
function commandFloor(argv: readonly string[]): Floor | null {
  const name = baseName(argv[0] ?? "");
  const rest = argv.slice(1);
  if (name === "git") return gitFloor(argv);
  if (DELETES.has(name)) return hard(`${name} deletes or ends something for good`, phraseOf(name === "kill" || name === "killall" || name === "pkill" ? `${name}` : "delete", lastTarget(rest)));
  if (OVERWRITES.has(name)) return hasFlag(rest, "-n", "--no-clobber") && name !== "rsync" ? write(`${name} copies or moves without overwriting`) : hard(`${name} can overwrite a file`, phraseOf("overwrite", lastTarget(rest)));
  if (name === "find" && hasFlag(rest, "-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls")) return hard("find that deletes, writes or runs a command", phraseOf("find delete"));
  if ((name === "sed" || name === "perl") && rest.some((arg) => /^-[a-zA-Z]*i/.test(arg) || arg.startsWith("--in-place"))) return hard(`${name} -i rewrites files in place`, phraseOf("overwrite", lastTarget(rest)));
  if (name === "tee" && !hasFlag(rest, "-a", "--append")) return hard("tee overwrites a file", phraseOf("overwrite", lastTarget(rest)));
  if (name === "ln" && hasFlag(rest, "-f", "-F", "--force")) return hard("ln -f replaces a file", phraseOf("overwrite", lastTarget(rest)));
  if (["npm", "yarn", "pnpm", "bun"].includes(name) && ["publish", "unpublish", "deprecate"].includes(rest[0] ?? "")) return hard("publishes a package for everyone", phraseOf(rest[0]!));
  if (name === "brew" && ["uninstall", "remove", "rm", "cleanup", "untap"].includes(rest[0] ?? "")) return hard("removes software", phraseOf("delete", lastTarget(rest.slice(1))));
  return null;
}

function matchesRule(rule: BucketRule, argv: readonly string[]): boolean {
  if (rule.argv.length === 0 || rule.argv.length > argv.length) return false;
  if (!rule.argv.every((part, i) => part === "*" || part === argv[i])) return false;
  if (rule.args === undefined || rule.args.length === 0) return true;
  const after = argv.slice(rule.argv.length);
  return rule.args.some((pattern) => {
    const glob = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    return after.some((arg) => glob.test(arg) || (pattern.startsWith("--") && arg.startsWith(`${pattern}=`)));
  });
}

/**
 * Where keys and passwords live: anything that names them, a read too, is destructive (always asked),
 * since what a read returns goes to the model.
 */
const SECRETS = /(^|\/)(\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|\.docker|\.kube|\.config\/gh|keychains|cookies|login data|\.env(\.[\w.-]+)?)(\/|$)/i;
export const touchesSecrets = (values: readonly string[]) => values.some((value) => SECRETS.test(value.normalize("NFKC").replace(/\\/g, "/")));

/**
 * Commands that run whatever they are given, or drive other apps and the system: approving one says
 * nothing about the next, so unlisted they are asked every time and never remembered (remembered.ts).
 */
export const RUNS_ANYTHING = new Set([
  "osascript", "shortcuts", "automator", "open", "sh", "bash", "zsh", "fish", "dash", "env", "xargs", "nohup", "sudo",
  "python", "python3", "node", "deno", "bun", "npx", "bunx", "ruby", "perl", "php", "swift", "tsx", "lua",
  "curl", "wget", "ssh", "scp", "sftp", "nc", "security", "launchctl", "defaults", "crontab", "tccutil", "sqlite3", "pbcopy", "pbpaste",
]);
export const runsAnything = (argv: readonly string[]) => RUNS_ANYTHING.has(baseName(argv[0] ?? ""));

/** On an open Mac, commands eve knows how to place; any other can do anything, so it is destructive. */
const KNOWN_CHANGES = new Set(["git", "mkdir", "touch"]);
const known = (argv: readonly string[]) => KNOWN_CHANGES.has(baseName(argv[0] ?? "")) || commandFloor(argv) !== null;

const listed = (prefixes: readonly (readonly string[])[] | undefined, argv: readonly string[]) =>
  (prefixes ?? []).some((prefix) => prefix.length > 0 && prefix.length <= argv.length && prefix.every((part, i) => part === argv[i]));

/**
 * A command's bucket. The owner's `buckets` rules decide when one matches (the
 * strictest, when several do); otherwise `reads` are safe and `commands` confirm.
 * A built-in floor then raises it: a hard floor always, a soft one only when
 * no rule of the owner's matched. What a probe found on the Mac (./probe), when
 * there is one, replaces the built-in floor: it is what the command would do
 * now, not what its shape might.
 */
export function classifyCommand(list: Allowlist, argv: readonly string[], probed?: Probed): Classified {
  const target = lastTarget(argv.slice(1));
  if (argv.length === 0 || isRefusedCommand(argv)) return { bucket: 3, why: "never run on this Mac", phrase: phraseOf("run", argv[0]) };
  if (touchesSecrets(argv)) return { bucket: 3, why: "it reaches keys or passwords", phrase: phraseOf(`run ${baseName(argv[0]!)}`) };
  const rules = (list.buckets ?? []).filter((rule) => matchesRule(rule, argv));
  const owner = rules.length > 0 ? max(...rules.map((rule) => BY_NAME[rule.bucket] ?? 3)) : null;
  const floor: Floor | null = probed !== undefined ? { bucket: probed.bucket, why: probed.why, ...(probed.phrase ? { phrase: probed.phrase } : {}), ...(probed.soft ? { soft: true } : {}) } : commandFloor(argv);
  const base: Bucket = owner ?? (listed(list.reads, argv) ? 1 : list.open && !known(argv) ? 3 : 2);
  const raise = floor !== null && (!floor.soft || owner === null) && floor.bucket > base;
  if (raise) return { bucket: floor.bucket, why: floor.why, ...(floor.bucket === 3 ? { phrase: floor.phrase ?? phraseOf("run", argv[0]) } : {}) };
  const placed = owner !== null ? `the allowlist puts it in ${BUCKET_NAMES[owner]}` : base === 1 ? "listed as a read" : base === 3 ? (runsAnything(argv) ? `${baseName(argv[0]!)} can run anything, so it is asked every time` : UNKNOWN_COMMAND) : "a change";
  const why = probed === undefined ? placed : owner !== null ? `${placed}; ${probed.why}` : probed.why;
  return { bucket: base, why, ...(base === 3 ? { phrase: floor?.phrase ?? phraseOf(`run ${baseName(argv[0]!)}`, target) } : {}) };
}

// ---- Apps and the browser ----

const TERMINALS = /^(terminal|iterm2?|warp|ghostty|kitty|alacritty|wezterm|hyper)$/i;
const SENDERS = /^(messages|mail|slack|discord|whatsapp|telegram|signal|microsoft teams|teams|outlook|microsoft outlook|zoom)$/i;
const ENTER = /^(return|enter|kp_enter|numpadenter)$/i;
/** Keys that delete, empty the trash or force-quit. */
const DELETE_KEYS = /^(cmd|command)\+(shift\+|option\+|alt\+)*(delete|backspace)$|^(cmd|command)\+(option|alt)\+(escape|esc)$/i;
/** What a button or link that sends, pays or deletes says. */
export const SUBMIT_WORDS = /\b(submit|send|pay|purchase|buy|order|checkout|check out|place order|confirm|delete|remove|erase|destroy|transfer|post|publish|sign up|book|reserve|donate|subscribe|unsubscribe|deactivate|close account|empty trash|discard|overwrite|replace|reset|wipe|merge|approve)\b/i;

const keys = (text: string) => text.toLowerCase().replace(/\s+/g, "");
const app = (args: Record<string, unknown>) => (typeof args.app === "string" ? args.app.trim() : "");
const text = (args: Record<string, unknown>, key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");

function classifyDo(args: Record<string, unknown>): Classified {
  const action = text(args, "action");
  const name = app(args);
  switch (action) {
    case "launch":
    case "open_url":
    case "open_folder":
      return touchesSecrets([text(args, "url"), text(args, "path")]) ? { bucket: 3, why: "it opens keys or passwords", phrase: phraseOf("open", name) } : { bucket: 1, why: "opening only shows something" };
    case "scroll":
      return { bucket: 1, why: "scrolling only moves the view" };
    case "right_click":
      return { bucket: 2, why: "a context menu only opens" };
    case "select":
      return labelled(text(args, "text")) ?? { bucket: 2, why: "a choice can be chosen back" };
    case "close_app":
    case "click":
    case "toggle":
      return { bucket: 2, why: action === "click" || action === "toggle" ? `a ${action} (the Mac checks what it presses)` : `${action.replace("_", " ")} can be undone` };
    case "type":
      return TERMINALS.test(name) ? { bucket: 3, why: "typing into a terminal can run anything", phrase: phraseOf("run in", name) } : { bucket: 2, why: "typing can be undone" };
    case "press": {
      const combo = keys(text(args, "text"));
      if (DELETE_KEYS.test(combo)) return { bucket: 3, why: `${combo} deletes or force-quits`, phrase: phraseOf("delete") };
      if (ENTER.test(combo) && TERMINALS.test(name)) return { bucket: 3, why: "return in a terminal runs what is typed", phrase: phraseOf("run in", name) };
      if ((ENTER.test(combo) || /^(cmd|command)\+(shift\+)?(d|return|enter)$/.test(combo)) && SENDERS.test(name)) return { bucket: 3, why: `that key sends in ${name}`, phrase: phraseOf("send") };
      return { bucket: 2, why: "a key press" };
    }
    default:
      return { bucket: 3, why: `"${action}" is not an action the hub knows`, phrase: phraseOf(action || "act") };
  }
}

function classifyBrowse(args: Record<string, unknown>): Classified {
  const action = text(args, "action");
  if (action === "open" || action === "look" || action === "read") return { bucket: 1, why: "browsing and reading" };
  if (action === "fill") return { bucket: 2, why: "filling a field can be undone" };
  if (action === "click") return { bucket: 2, why: "a click (the Mac checks what it presses)" };
  if (action === "press") return ENTER.test(keys(text(args, "text"))) ? { bucket: 3, why: "enter submits a form", phrase: phraseOf("submit") } : { bucket: 2, why: "a key press" };
  return { bucket: 3, why: `"${action}" is not an action the hub knows`, phrase: phraseOf(action || "act") };
}

/**
 * Where a companion call lands, from its tool and arguments alone. The
 * companion adds what only the Mac knows (`raiseOnMac` in the companion):
 * what a ref is labelled, whether a write overwrites what git cannot restore.
 */
export function classifyCall(list: Allowlist, tool: string, args: Record<string, unknown>): Classified {
  switch (tool) {
    case "run":
      return classifyCommand(list, Array.isArray(args.argv) ? args.argv.map(String) : []);
    case "look":
      return { bucket: 1, why: "an app snapshot" };
    case "find":
      return { bucket: 1, why: "finding a folder by its name" };
    case "write":
      if (touchesSecrets([text(args, "path")])) return { bucket: 3, why: "it changes keys or passwords", phrase: phraseOf("overwrite", text(args, "path")) };
      return { bucket: 2, why: "a file edit in an allowed folder (the Mac checks it does not overwrite what git cannot restore)" };
    case "shortcut": {
      const action = text(args, "action");
      if (action === "list") return { bucket: 1, why: "listing Shortcuts" };
      if (action === "copy") return { bucket: 2, why: "setting the clipboard" };
      // A Shortcut can send, pay or delete, and the hub cannot see inside it.
      return { bucket: 3, why: `the Shortcut "${text(args, "name").slice(0, 60)}" may do anything`, phrase: phraseOf("run", text(args, "name")) };
    }
    case "mcp": {
      const action = text(args, "action");
      if (action === "list") return { bucket: 1, why: "listing local MCP tools" };
      const toolName = text(args, "tool");
      if (action === "call" && /^(get|list|search|read|find)_/i.test(toolName)) return { bucket: 1, why: `reading with MCP tool "${toolName.slice(0, 60)}"` };
      // Never trust readOnly flags in args: any other MCP tool call may change, send or delete.
      return { bucket: 3, why: `MCP tool "${(toolName || action || "call").slice(0, 60)}" may change things`, phrase: phraseOf("run", toolName || text(args, "server") || "mcp") };
    }
    case "do":
      return classifyDo(args);
    case "browse":
      return classifyBrowse(args);
    // Seeing: what is in front, a picture of a window (never of passwords or private browsing), files, the clipboard.
    case "context":
    case "shot":
    case "clipboard":
      return { bucket: 1, why: "only looks" };
    case "files":
      if (touchesSecrets([text(args, "path"), text(args, "folder")])) return { bucket: 3, why: "it reads keys or passwords", phrase: phraseOf("read", text(args, "path")) };
      return { bucket: 1, why: "reading files" };
    default:
      return { bucket: 3, why: `"${tool}" is not a tool the hub knows`, phrase: phraseOf(tool || "act") };
  }
}

/** The stricter of two classifications. */
export const stricter = (a: Classified, b: Classified): Classified => (b.bucket > a.bucket ? b : a);

/** A label that a button or link carries that sends, pays or deletes, as a destructive classification; null when it does not. */
export function labelled(label: string): Classified | null {
  const found = SUBMIT_WORDS.exec(label);
  if (found === null) return null;
  const word = found[0].toLowerCase();
  return { bucket: 3, why: `it presses "${label.trim().slice(0, 60)}"`, phrase: phraseOf(/delete|remove|erase|destroy|wipe|discard/.test(word) ? "delete" : "submit") };
}

// ---- The spoken yes ----

const AFFIRM = /\b(yes|yeah|yep|confirm|confirmed|approve|approved|go ahead|do it)\b/;
const NEGATE = /\b(no|not|nope|don t|dont|deny|denied|cancel|stop|wait|never|reject|rejected)\b/;

/**
 * Whether spoken words confirm a destructive action: a yes, no "no", and every
 * word of the phrase (the verb, or one it allows, and the file or branch it
 * names), matched with spaces and punctuation removed so "to do" says "todo".
 * A bare yes never does; nor does a tap, which carries no words at all.
 */
export function confirmsAction(words: string, phrase: Phrase): boolean {
  const said = words.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  if (!AFFIRM.test(said) || NEGATE.test(said)) return false;
  const all = squeeze(said);
  return phrase.groups.length > 0 && phrase.groups.every((group) => group.some((word) => all.includes(squeeze(word))));
}

// ---- The approval card ----

export const REVERSIBLE_MARK = "Reversible.";
/** A command eve has no rule for: asked, as what cannot be undone is, but said plainly. */
export const UNKNOWN_MARK = "Not known to eve:";
export const UNKNOWN_COMMAND = "eve does not know this command";
export const DESTRUCTIVE_MARK = "Destructive, cannot be undone:";

/**
 * Why, as a card shows it: one plain line, in brackets after what it does.
 * It can carry text from the Mac (a button's label), so quotes and brackets are
 * taken out: nothing in it can pass for the words to say.
 */
export const cardReason = (why: string) => why.replace(/["“”]/g, "'").replace(/[()[\]]/g, "").replace(/\s+/g, " ").trim().replace(/[.;:,]+$/, "").slice(0, 160);

/** The card's words for a bucket, with why it is in it: the console, Telegram and the charm all read them. */
export function approvalPrompt(label: string, classified: Classified): string {
  // Not known is not known to be destructive: the card says which, and what approving it does.
  if (classified.bucket === 3 && classified.why === UNKNOWN_COMMAND) return `${UNKNOWN_MARK} ${label}. Once you approve it, this exact command runs again without asking. Approve?`;
  const why = cardReason(classified.why);
  const what = why === "" ? label : `${label} (${why})`;
  if (classified.bucket === 3) return `${DESTRUCTIVE_MARK} ${what}. Approve?`;
  return `${REVERSIBLE_MARK} Approve ${what}?`;
}

/** What the charm reads back from a card: its bucket, and for a destructive one the phrase to say (the last quoted, which the card itself writes). */
export function promptBucket(prompt: string): { bucket: Bucket; phrase: string | null } {
  if (prompt.startsWith(UNKNOWN_MARK)) return { bucket: 3, phrase: null };
  if (prompt.startsWith(DESTRUCTIVE_MARK)) return { bucket: 3, phrase: [...prompt.matchAll(/"yes, ([^"]+)"/g)].at(-1)?.[1] ?? null };
  return { bucket: 2, phrase: null };
}

/** A phrase as read back from a card: each word must be said (its verb may be a synonym). */
export const phraseFromText = (text: string): Phrase => ({ text, groups: text.split(/\s+/).filter(Boolean).map((word) => VERBS[word] ?? [word]) });

/** Parses `buckets` from an allowlist file; null when it is not a list of rules. */
export function parseBucketRules(raw: unknown): BucketRule[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const rules: BucketRule[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return null;
    const { argv, args, bucket } = entry as Record<string, unknown>;
    const strings = (v: unknown) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x !== "");
    if (!strings(argv) || (args !== undefined && !strings(args)) || typeof bucket !== "string" || !(bucket in BY_NAME)) return null;
    rules.push({ argv: argv as string[], ...(args === undefined ? {} : { args: args as string[] }), bucket: bucket as BucketName });
  }
  return rules;
}
