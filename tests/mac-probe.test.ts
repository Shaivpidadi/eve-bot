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
