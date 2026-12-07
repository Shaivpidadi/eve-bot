import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Allowlist } from "../agent/lib/mac/allowlist";
import type { Classified } from "../agent/lib/mac/buckets";
import { isReadOnlyGit } from "../agent/lib/mac/probe";
import { classifyOnMac, readOnly, realMachine, Refused, runCall, type Machine } from "../companion/executors";

/**
 * What a Mac action would actually do, checked on the Mac before anyone is
 * asked and again right before it runs (docs/mac.md, "What it would do,
 * checked first"). Real repositories in a temporary folder: a clone of a bare
 * "remote", so a push has somewhere to go.
 */
let root: string;
let work: string;
let list: Allowlist;

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: work, encoding: "utf8" }).trim();
const put = (file: string, text: string) => writeFileSync(join(work, file), text);
const commit = (file: string, text: string) => (put(file, text), git("add", file), git("commit", "-q", "-m", `edit ${file}`));
const remoteHead = () => execFileSync("git", ["--git-dir", join(root, "remote.git"), "rev-parse", "refs/heads/main"], { encoding: "utf8" }).trim();

const ask = (argv: string[]) => runCall(list, "classify", { call: { tool: "run", args: { argv, cwd: work } } }) as Promise<Classified>;
const act = (argv: string[], approved: number, effect?: string) => runCall(list, "run", { argv, cwd: work, approved, ...(effect !== undefined ? { effect } : {}) });
const askWrite = (path: string) => runCall(list, "classify", { call: { tool: "write", args: { path } } }) as Promise<Classified>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "eve-probe-")));
  work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", join(root, "remote.git")]);
  execFileSync("git", ["clone", "-q", join(root, "remote.git"), work], { stdio: "ignore" });
  git("symbolic-ref", "HEAD", "refs/heads/main");
  commit("notes.md", "milk\n");
  git("push", "-q", "-u", "origin", "main");
  git("branch", "topic");
  list = {
    apps: ["Notes"],
    hosts: ["example.com"],
    commands: [["git", "push"], ["git", "checkout"], ["git", "commit"], ["rm"], ["mv"], ["cp"]],
    reads: [["git", "status"]],
    writeFolders: [work],
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("git push, by what it would send", () => {
  it("is a no-op when there is nothing to send: safe, and never run", async () => {
    const found = await ask(["git", "push"]);
    expect(found).toMatchObject({ bucket: 1, noop: true, why: expect.stringContaining("nothing to send") });
    expect(await ask(["git", "push", "origin", "main"])).toMatchObject({ bucket: 1, noop: true });
    const before = remoteHead();
    expect(await act(["git", "push"], 1, found.effect)).toMatchObject({ exitCode: 0, notRun: expect.stringContaining("nothing to send") });
    expect(remoteHead()).toBe(before);
  });

  it("is destructive when it would send commits, and says how many", async () => {
    commit("notes.md", "milk\neggs\n");
    commit("todo.md", "call mom\n");
    const found = await ask(["git", "push"]);
    expect(found).toMatchObject({ bucket: 3, why: "it sends 2 commits to origin/main", phrase: { text: "push main" } });
    expect(await ask(["git", "push", "-u", "origin", "main"])).toMatchObject({ bucket: 3, why: "it sends 2 commits to origin/main" });
    expect(await ask(["git", "push", "origin", "HEAD:main"])).toMatchObject({ bucket: 3 });
    // A tap's approval is confirm: refused. The spoken one runs it.
    await expect(act(["git", "push"], 2, found.effect)).rejects.toThrow(/destructive.*approved as confirm/);
    expect(remoteHead()).not.toBe(git("rev-parse", "HEAD"));
    await act(["git", "push"], 3, found.effect);
    expect(remoteHead()).toBe(git("rev-parse", "HEAD"));
  });

  it("is destructive when it would make a branch on the remote", async () => {
    git("checkout", "-q", "-b", "feature");
    commit("idea.md", "x\n");
    expect(await ask(["git", "push", "-u", "origin", "feature"])).toMatchObject({ bucket: 3, why: expect.stringContaining("has no branch feature") });
    expect(await ask(["git", "push"])).toMatchObject({ bucket: 3, why: expect.stringContaining("no upstream") });
  });

  it("keeps force, delete, mirror, all and tags destructive, even with nothing to send", async () => {
    for (const argv of [["git", "push", "--force"], ["git", "push", "-f", "origin", "main"], ["git", "push", "origin", "+main"], ["git", "push", "origin", ":topic"], ["git", "push", "--delete", "origin", "topic"], ["git", "push", "--mirror"], ["git", "push", "--all"], ["git", "push", "--tags"], ["git", "push", "--force-with-lease"]]) {
      const found = await ask(argv);
      expect(found.bucket, argv.join(" ")).toBe(3);
      expect(found.noop, argv.join(" ")).toBeUndefined();
    }
  });

  it("keeps the floor when the repository's settings would push more than the branch", async () => {
    git("config", "push.followTags", "true");
    expect(await ask(["git", "push"])).toMatchObject({ bucket: 3, why: expect.stringContaining("sends commits to the remote") });
    git("config", "--unset", "push.followTags");
    git("config", "push.default", "matching");
    expect(await ask(["git", "push"])).toMatchObject({ bucket: 3 });
  });

  it("lets an owner's rule still place a push that sends commits in confirm, saying what it sends", async () => {
    list = { ...list, buckets: [{ argv: ["git", "push"], bucket: "confirm" }] };
    commit("todo.md", "call mom\n");
    expect(await ask(["git", "push"])).toMatchObject({ bucket: 2, why: "the allowlist puts it in confirm; it sends 1 commit to origin/main" });
  });
});

describe("git checkout <name>", () => {
  it("is confirm when it only switches branch", async () => {
    expect(await ask(["git", "checkout", "topic"])).toMatchObject({ bucket: 2, why: expect.stringContaining("only switches to topic") });
    // Changes to other files are carried over, never thrown away.
    put("notes.md", "changed\n");
    expect(await ask(["git", "checkout", "topic"])).toMatchObject({ bucket: 2 });
  });

  it("is destructive when it would throw away uncommitted changes to a file of that name", async () => {
    expect(await ask(["git", "checkout", "notes.md"])).toMatchObject({ bucket: 2, why: expect.stringContaining("no uncommitted changes") });
    put("notes.md", "changed\n");
    expect(await ask(["git", "checkout", "notes.md"])).toMatchObject({ bucket: 3, why: "it would throw away uncommitted changes to notes.md", phrase: { text: "checkout notes" } });
    // A branch and a changed file of the same name: the stricter.
    commit("topic", "a file called topic\n");
    put("topic", "changed\n");
    expect(await ask(["git", "checkout", "topic"])).toMatchObject({ bucket: 3, why: expect.stringContaining("topic") });
  });

  it("keeps the static floor for the forms it does not probe", async () => {
    expect(await ask(["git", "checkout", "-b", "new"])).toMatchObject({ bucket: 2 });
    for (const argv of [["git", "checkout", "--", "notes.md"], ["git", "checkout", "-f", "topic"], ["git", "checkout", "."], ["git", "checkout", "topic", "--", "notes.md"]]) expect((await ask(argv)).bucket, argv.join(" ")).toBe(3);
  });
});

describe("file writes", () => {
  it("is confirm for a new file, or one git holds unchanged; destructive for one git cannot bring back", async () => {
    expect(await askWrite(join(work, "new.md"))).toMatchObject({ bucket: 2, why: "new.md is a new file" });
    expect(await askWrite(join(work, "notes.md"))).toMatchObject({ bucket: 2, why: expect.stringContaining("git holds notes.md") });
    put("notes.md", "changed\n");
    expect(await askWrite(join(work, "notes.md"))).toMatchObject({ bucket: 3, why: "it replaces notes.md, which git cannot bring back", phrase: { text: "overwrite notes" } });
    put("scratch.md", "not in git\n");
    expect(await askWrite(join(work, "scratch.md"))).toMatchObject({ bucket: 3 });
  });

  it("never writes through a link that leads nowhere", async () => {
    symlinkSync(join(root, "elsewhere.md"), join(work, "dangling.md"));
    expect(await askWrite(join(work, "dangling.md"))).toMatchObject({ bucket: 3, why: expect.stringContaining("a link") });
    await expect(runCall(list, "write", { path: join(work, "dangling.md"), content: "x", approved: 3 })).rejects.toBeInstanceOf(Refused);
    expect(existsSync(join(root, "elsewhere.md"))).toBe(false);
  });
});

describe("rm, mv and cp", () => {
  it("rm is destructive only when what it names is there", async () => {
    expect(await ask(["rm", "gone.md"])).toMatchObject({ bucket: 2, why: "gone.md does not exist, so nothing is deleted" });
    expect(await ask(["rm", "notes.md"])).toMatchObject({ bucket: 3, why: "it deletes notes.md, which exists", phrase: { text: "delete notes" } });
    mkdirSync(join(work, "old"));
    expect(await ask(["rm", "-rf", "old", "gone.md"])).toMatchObject({ bucket: 3, why: expect.stringContaining("old") });
  });

  it("mv and cp onto a path that does not exist are confirm; onto one that does, destructive", async () => {
    put("a.md", "a\n");
    put("b.md", "b\n");
    expect(await ask(["mv", "a.md", "c.md"])).toMatchObject({ bucket: 2, why: "c.md does not exist yet, so nothing is overwritten" });
    expect(await ask(["mv", "a.md", "b.md"])).toMatchObject({ bucket: 3, why: "it overwrites b.md, which exists already", phrase: { text: "overwrite b" } });
    expect(await ask(["cp", "a.md", "c.md"])).toMatchObject({ bucket: 2 });
    expect(await ask(["cp", "a.md", "b.md"])).toMatchObject({ bucket: 3 });
    // Into a folder: what lands there by the same name.
    mkdirSync(join(work, "box"));
    expect(await ask(["cp", "a.md", "box"])).toMatchObject({ bucket: 2 });
    put("box/a.md", "older\n");
    expect(await ask(["cp", "a.md", "box"])).toMatchObject({ bucket: 3 });
    // And it runs, approved with one tap, when nothing is overwritten.
    const found = await ask(["mv", "a.md", "c.md"]);
    await act(["mv", "a.md", "c.md"], 2, found.effect);
    expect(readFileSync(join(work, "c.md"), "utf8")).toBe("a\n");
  });

  it("keeps the floor for a target outside the folders it may change", async () => {
    expect(await ask(["rm", "../outside.md"])).toMatchObject({ bucket: 3 });
    expect(await ask(["cp", "notes.md", "../copy.md"])).toMatchObject({ bucket: 3 });
    // mv takes its source away: one from outside them is not lowered either.
    writeFileSync(join(root, "outside.md"), "x\n");
    expect(await ask(["mv", "../outside.md", "new.md"])).toMatchObject({ bucket: 3 });
  });

  it("keeps the floor when an option follows a path, which macOS reads as one more path", async () => {
    put("-rf", "a file by that name\n");
    expect(await ask(["rm", "gone.md", "-rf"])).toMatchObject({ bucket: 3 });
    expect(await ask(["mv", "a.md", "c.md", "-f"])).toMatchObject({ bucket: 3 });
    expect(await ask(["rm", "--", "gone.md", "-x"])).toMatchObject({ bucket: 2 });   // after --, a path by any name; -x is not there
    expect(await ask(["rm", "--", "-rf"])).toMatchObject({ bucket: 3 });
  });
});

describe("a probe that fails, times out or cannot tell", () => {
  const broken = (exec: Machine["exec"]): Machine => ({ ...realMachine, exec });

  it("falls to destructive", async () => {
    const failing = broken(async () => ({ code: 128, stdout: "", stderr: "fatal" }));
    for (const argv of [["git", "push"], ["git", "checkout", "topic"]]) {
      const found = await classifyOnMac(list, "run", { argv, cwd: work }, failing);
      expect(found, argv.join(" ")).toMatchObject({ bucket: 3, why: expect.stringContaining("could not check") });
    }
    const throwing = broken(async () => Promise.reject(new Error("spawn git ENOENT")));
    expect(await classifyOnMac(list, "run", { argv: ["git", "checkout", "topic"], cwd: work }, throwing)).toMatchObject({ bucket: 3 });
    // The folder is gone: a write cannot be checked.
    expect(await classifyOnMac(list, "write", { path: join(work, "missing", "x.md") })).toMatchObject({ bucket: 3, phrase: { text: "overwrite x" } });
  });

  it("falls to destructive when it takes too long", async () => {
    const stuck = broken(() => new Promise(() => undefined));
    expect(await classifyOnMac(list, "run", { argv: ["git", "push"], cwd: work }, stuck, 50)).toMatchObject({ bucket: 3, why: expect.stringContaining("took too long") });
  });

  it("falls to destructive when what a click presses cannot be read", async () => {
    const blind: Machine = { exec: async () => ({ code: 1, stdout: "", stderr: "no such ref" }), realpath: async (path) => path, writeFile: async () => undefined };
    expect(await classifyOnMac(list, "browse", { action: "click", ref: "@e9" }, blind)).toMatchObject({ bucket: 3, why: "what it presses could not be read" });
  });
});

describe("what it would do changed between the approval and the run", () => {
  it("refuses a push that would now send more than was approved, and asks again", async () => {
    commit("todo.md", "call mom\n");
    const approved = await ask(["git", "push"]);
    commit("todo.md", "call mom\nbuy milk\n");
    const before = remoteHead();
    await expect(act(["git", "push"], 3, approved.effect)).rejects.toThrow(/changed since it was approved.*Ask again/);
    expect(remoteHead()).toBe(before);
  });

  it("refuses a no-op push that now has commits to send", async () => {
    const approved = await ask(["git", "push"]);
    commit("todo.md", "call mom\n");
    await expect(act(["git", "push"], 1, approved.effect)).rejects.toThrow(/destructive.*approved as safe/);
  });

  it("refuses a checkout approved as a branch switch once a file of that name has changes", async () => {
    commit("topic", "a file called topic\n");
    const approved = await ask(["git", "checkout", "topic"]);
    expect(approved.bucket).toBe(2);
    put("topic", "precious edits\n");
    await expect(act(["git", "checkout", "topic"], 2, approved.effect)).rejects.toThrow(/destructive/);
    expect(readFileSync(join(work, "topic"), "utf8")).toBe("precious edits\n");
  });

  it("refuses a delete approved for one file once it has changed, and a write approved as new once the file exists", async () => {
    put("old.md", "v1\n");
    const approved = await ask(["rm", "old.md"]);
    put("old.md", "v2, written since\n");
    await expect(act(["rm", "old.md"], 3, approved.effect)).rejects.toThrow(/changed since it was approved/);
    expect(existsSync(join(work, "old.md"))).toBe(true);
    const fresh = await askWrite(join(work, "plan.md"));
    put("plan.md", "someone else's plan\n");
    await expect(runCall(list, "write", { path: join(work, "plan.md"), content: "mine", approved: 2, effect: fresh.effect })).rejects.toBeInstanceOf(Refused);
    expect(readFileSync(join(work, "plan.md"), "utf8")).toBe("someone else's plan\n");
  });

  it("refuses a click once what the ref presses is something else", async () => {
    let label = "Read more";
    const page: Machine = { exec: async (_file, args) => ({ code: 0, stdout: args.includes("url") ? "https://example.com/news" : args.includes("text") ? label : "", stderr: "" }), realpath: async (path) => path, writeFile: async () => undefined };
    const found = (await runCall(list, "classify", { call: { tool: "browse", args: { action: "click", ref: "@e5" } } }, page)) as Classified;
    expect(found).toMatchObject({ bucket: 2, why: expect.stringContaining("Read more") });
    label = "Load comments";
    await expect(runCall(list, "browse", { action: "click", ref: "@e5", approved: 2, effect: found.effect }, page)).rejects.toThrow(/changed since it was approved/);
    label = "Read more";
    await runCall(list, "browse", { action: "click", ref: "@e5", approved: 2, effect: found.effect }, page);
  });

  it("matches a long effect, many files deleted, by its hash, and still refuses it once one has changed", async () => {
    const names = Array.from({ length: 80 }, (_, i) => `file-with-a-long-name-${i}.md`);
    for (const name of names) put(name, "x\n");
    const found = await ask(["rm", ...names]);
    expect(found).toMatchObject({ bucket: 3, effect: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
    put(names[40]!, "changed since\n");
    await expect(act(["rm", ...names], 3, found.effect)).rejects.toThrow(/changed since it was approved/);
    expect(existsSync(join(work, names[0]!))).toBe(true);
    const now = await ask(["rm", ...names]);
    await act(["rm", ...names], 3, now.effect);
    expect(existsSync(join(work, names[0]!))).toBe(false);
  });

  it("refuses when it can no longer be checked", async () => {
    commit("todo.md", "call mom\n");
    const approved = await ask(["git", "push"]);
    const failing: Machine = { ...realMachine, exec: async (file, args, options) => (args.includes("rev-list") ? { code: 128, stdout: "", stderr: "fatal" } : realMachine.exec(file, args, options)) };
    await expect(runCall(list, "run", { argv: ["git", "push"], cwd: work, approved: 3, effect: approved.effect }, failing)).rejects.toThrow(/cannot be checked/);
  });

  it("clicks a payment page's button only as destructive, whatever it says", async () => {
    const pay: Machine = { exec: async (_file, args) => ({ code: 0, stdout: args.includes("url") ? "https://example.com/checkout/step-2" : args.includes("text") ? "Continue" : "", stderr: "" }), realpath: async (path) => path, writeFile: async () => undefined };
    expect(await runCall(list, "classify", { call: { tool: "browse", args: { action: "click", ref: "@e2" } } }, pay)).toMatchObject({ bucket: 3, phrase: { text: "submit" } });
  });
});

describe("a probe only reads", () => {
  it("runs only git's read commands, with no hooks, fsmonitor or locks, and changes nothing", async () => {
    commit("todo.md", "call mom\n");
    put("notes.md", "changed\n");
    put("a.md", "a\n");
    const ran: string[][] = [];
    const wrote: string[] = [];
    const watched: Machine = { ...realMachine, exec: (file, args, options) => (ran.push([file, ...args]), realMachine.exec(file, args, options)), writeFile: async (path) => void wrote.push(path) };
    const state = () => [git("rev-parse", "HEAD"), remoteHead(), git("status", "--porcelain"), readFileSync(join(work, "notes.md"), "utf8"), git("for-each-ref")].join("|");
    const before = state();
    for (const argv of [["git", "push"], ["git", "push", "origin", "main"], ["git", "checkout", "notes.md"], ["git", "checkout", "topic"], ["rm", "a.md"], ["mv", "a.md", "notes.md"], ["cp", "a.md", "z.md"]]) {
      await runCall(list, "classify", { call: { tool: "run", args: { argv, cwd: work } } }, watched);
    }
    await runCall(list, "classify", { call: { tool: "write", args: { path: join(work, "notes.md") } } }, watched);
    expect(ran.length).toBeGreaterThan(10);
    for (const call of ran) {
      expect(call.slice(0, 8), call.join(" ")).toEqual(["git", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", work]);
      expect(isReadOnlyGit(call.slice(8)), call.join(" ")).toBe(true);
    }
    expect(wrote).toEqual([]);
    expect(state()).toBe(before);
  });

  it("refuses anything else a probe might ask for, before it reaches the Mac", async () => {
    const ran: string[] = [];
    const io = readOnly({ ...realMachine, exec: async (file, args) => (ran.push([file, ...args].join(" ")), { code: 0, stdout: "", stderr: "" }) });
    for (const args of [["push"], ["commit", "-m", "x"], ["config", "user.name", "x"], ["config", "--get", "a", "b"], ["symbolic-ref", "HEAD", "refs/heads/x"], ["checkout", "topic"], ["status", "-c", "x"], ["gc"]]) {
      await expect(io.git(work, args), args.join(" ")).rejects.toThrow(/only reads/);
    }
    await expect(io.browser(["click", "@e1"])).rejects.toThrow(/only reads/);
    await expect(io.desktop(["press", "return"])).rejects.toThrow(/only reads/);
    expect(ran).toEqual([]);
  });
});

describe("sudo, whatever is found", () => {
  it("is refused outright, and nothing is probed or run", async () => {
    const ran: string[] = [];
    const watched: Machine = { ...realMachine, exec: async (file, args) => (ran.push([file, ...args].join(" ")), { code: 0, stdout: "", stderr: "" }) };
    const open = { ...list, commands: [...list.commands, ["sudo"], ["env"]] };
    for (const argv of [["sudo", "rm", "x"], ["env", "sudo", "git", "push"], ["/usr/bin/sudo", "ls"], ["su", "root"], ["doas", "ls"], ["login", "root"]]) {
      expect(await runCall(open, "classify", { call: { tool: "run", args: { argv, cwd: work } } }, watched), argv.join(" ")).toMatchObject({ bucket: 3 });
      await expect(runCall(open, "run", { argv, cwd: work, approved: 3 }, watched), argv.join(" ")).rejects.toBeInstanceOf(Refused);
    }
    expect(ran).toEqual([]);
  });
});
