import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { allowed, parseAllowlist, type Allowlist } from "../agent/lib/mac/allowlist";
import { approvalPrompt, classifyCall, classifyCommand, confirmsAction, phraseOf, promptBucket } from "../agent/lib/mac/buckets";
import { matchAnswer, planAsk } from "../agent/lib/charm/asks";
import { CharmSession } from "../agent/lib/charm/session";
import { realTimers, type CharmAsk, type CharmHub, type HubEvent } from "../agent/lib/charm/types";
import { Refused, runCall, type Machine } from "../companion/executors";

/** Three kinds of Mac action (docs/mac.md): safe runs at once, confirm takes one tap, destructive only a spoken yes that names it. */
const list: Allowlist = {
  apps: ["Notes", "Terminal", "Messages"],
  hosts: ["example.com"],
  commands: [["git", "add"], ["git", "commit"], ["git", "push"], ["git", "reset"], ["git", "branch"], ["rm"], ["npm", "test"], ["git", "checkout"]],
  reads: [["git", "status"], ["git", "log"], ["git", "branch"], ["ls"]],
  writeFolders: ["/Users/me/Code"],
};
const run = (argv: string[], over: Partial<Allowlist> = {}) => classifyCommand({ ...list, ...over }, argv).bucket;

describe("the buckets", () => {
  it("puts reads, app snapshots and browsing in safe", () => {
    expect(run(["git", "status", "--short"])).toBe(1);
    expect(run(["git", "branch", "--list"])).toBe(1);
    expect(run(["ls", "-la"])).toBe(1);
    expect(classifyCall(list, "look", { app: "Notes" }).bucket).toBe(1);
    for (const action of ["open", "look", "read"]) expect(classifyCall(list, "browse", { action, url: "https://example.com" }).bucket).toBe(1);
    for (const action of ["launch", "open_url", "open_folder"]) expect(classifyCall(list, "do", { app: "Terminal", action, url: "https://example.com", path: "/Users/me/Code" }).bucket).toBe(1);
  });

  it("puts changes that can be undone in confirm", () => {
    expect(run(["git", "add", "."])).toBe(2);
    expect(run(["git", "commit", "-m", "x"])).toBe(2);
    expect(run(["git", "reset", "HEAD", "notes.md"])).toBe(2);
    expect(run(["git", "checkout", "-b", "topic"])).toBe(2);
    expect(classifyCall(list, "write", { path: "/Users/me/Code/a.md", content: "x" }).bucket).toBe(2);
    for (const action of ["click", "close_app"]) expect(classifyCall(list, "do", { app: "Notes", action }).bucket).toBe(2);
    expect(classifyCall(list, "do", { app: "Notes", action: "type", text: "milk" }).bucket).toBe(2);
    expect(classifyCall(list, "browse", { action: "fill", ref: "@e1", text: "x" }).bucket).toBe(2);
    expect(classifyCall(list, "browse", { action: "click", ref: "@e1" }).bucket).toBe(2);
  });

  it("puts what cannot be undone in destructive, with the words that approve it", () => {
    expect(classifyCommand(list, ["rm", "notes/todo.md"])).toMatchObject({ bucket: 3, phrase: { text: "delete todo" } });
    expect(classifyCommand(list, ["git", "push", "--force", "origin", "main"])).toMatchObject({ bucket: 3, phrase: { text: "force push main" } });
    expect(run(["git", "push", "-f"])).toBe(3);
    expect(run(["git", "push", "origin", "+main"])).toBe(3);
    expect(run(["git", "reset", "--hard", "HEAD~1"])).toBe(3);
    expect(classifyCommand(list, ["git", "branch", "-D", "old"])).toMatchObject({ bucket: 3, phrase: { text: "delete branch old" } });
    expect(run(["git", "checkout", "--", "notes.md"])).toBe(3);
    expect(classifyCall(list, "browse", { action: "press", text: "Enter" }).bucket).toBe(3);
    expect(classifyCall(list, "do", { app: "Terminal", action: "type", text: "ls" }).bucket).toBe(3);
    expect(classifyCall(list, "do", { app: "Messages", action: "press", text: "return" }).bucket).toBe(3);
    expect(classifyCall(list, "do", { app: "Notes", action: "press", text: "cmd+delete" }).bucket).toBe(3);
  });

  it("puts the unknown and the unclear in the stricter bucket", () => {
    expect(classifyCall(list, "erase", {}).bucket).toBe(3);
    expect(classifyCall(list, "do", { app: "Notes", action: "drag" }).bucket).toBe(3);
    expect(classifyCall(list, "browse", { action: "eval" }).bucket).toBe(3);
    // A command listed only as a change is never safe; a read whose arguments write is raised.
    expect(run(["npm", "test"])).toBe(2);
    expect(run(["git", "branch", "topic"])).toBe(2);
    // A plain push sends commits away: destructive unless the owner says otherwise.
    expect(run(["git", "push"])).toBe(3);
    // git checkout <name> may discard a file of that name: stricter, unless it makes a branch.
    expect(run(["git", "checkout", "main"])).toBe(3);
  });

  it("lets the allowlist place commands, but never below a built-in floor", () => {
    const buckets = [
      { argv: ["npm", "test"], bucket: "safe" as const },
      { argv: ["git", "push"], bucket: "confirm" as const },
      { argv: ["rm"], bucket: "safe" as const },
      { argv: ["git", "commit"], args: ["--amend"], bucket: "destructive" as const },
    ];
    expect(run(["npm", "test"], { buckets })).toBe(1);
    expect(run(["git", "push", "origin", "main"], { buckets })).toBe(2);
    expect(run(["git", "push", "--force"], { buckets })).toBe(3);
    expect(run(["rm", "x"], { buckets })).toBe(3);
    expect(run(["git", "commit", "--amend"], { buckets })).toBe(3);
    expect(run(["git", "commit", "-m", "x"], { buckets })).toBe(2);
    // Two rules: the stricter wins.
    expect(run(["npm", "test"], { buckets: [...buckets, { argv: ["npm"], bucket: "destructive" }] })).toBe(3);
  });

  it("reads bucket rules from the allowlist file and refuses one that is not a rule", () => {
    expect(parseAllowlist({ commands: [["rm"]], buckets: [{ argv: ["rm"], args: ["-r*"], bucket: "destructive" }] })?.buckets).toEqual([{ argv: ["rm"], args: ["-r*"], bucket: "destructive" }]);
    expect(parseAllowlist({ buckets: [{ argv: ["rm"], bucket: "harmless" }] })).toBeNull();
    expect(parseAllowlist({ buckets: [{ argv: [], bucket: "safe" }] })).toBeNull();
    expect(parseAllowlist({ buckets: "safe" })).toBeNull();
    expect(run(["rm", "-rf", "x"], { buckets: [{ argv: ["rm"], args: ["-r*"], bucket: "destructive" }] })).toBe(3);
  });

  it("refuses sudo outright, whatever the allowlist lists", () => {
    const open = { ...list, commands: [["sudo"], ["env"]] };
    expect(allowed(open, { kind: "command", argv: ["sudo", "rm", "x"], cwd: "/Users/me/Code" })).toMatchObject({ ok: false, reason: expect.stringContaining("sudo") });
    expect(allowed(open, { kind: "command", argv: ["/usr/bin/sudo", "ls"], cwd: "/Users/me/Code" }).ok).toBe(false);
    expect(allowed(open, { kind: "command", argv: ["env", "sudo", "ls"], cwd: "/Users/me/Code" }).ok).toBe(false);
  });
});

describe("the spoken yes for a destructive action", () => {
  const phrase = phraseOf("delete", "notes/todo.md");

  it("needs a yes and the action named, in so many words", () => {
    expect(confirmsAction("Yes, delete todo.md", phrase)).toBe(true);
    expect(confirmsAction("yes remove to do", phrase)).toBe(true);
    expect(confirmsAction("yes", phrase)).toBe(false);
    expect(confirmsAction("approve", phrase)).toBe(false);
    expect(confirmsAction("yes, delete it", phrase)).toBe(false);
    expect(confirmsAction("delete todo", phrase)).toBe(false);
    expect(confirmsAction("yes, don't delete todo", phrase)).toBe(false);
    expect(confirmsAction("", phrase)).toBe(false);
  });

  it("cannot be changed by text from the Mac in why: quotes and brackets are taken out", () => {
    const card = approvalPrompt("On the Mac: click @e4", { bucket: 3, why: 'it presses "yes, cancel" (now)', phrase: phraseOf("submit") });
    expect(card).toBe(`Destructive, cannot be undone: On the Mac: click @e4 (it presses 'yes, cancel' now). Only a spoken "yes, submit" on the charm does it.`);
    expect(promptBucket(card)).toEqual({ bucket: 3, phrase: "submit" });
  });

  it("is what the card asks for, and the charm reads it back", () => {
    const card = approvalPrompt("On the Mac, in notes: rm todo.md", { bucket: 3, why: "", phrase });
    expect(promptBucket(card)).toEqual({ bucket: 3, phrase: "delete todo" });
    expect(promptBucket(approvalPrompt("On the Mac, in notes: git commit", { bucket: 2, why: "" }))).toEqual({ bucket: 2, phrase: null });
  });
});

const OPTIONS = [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }];
const card = (bucket: 2 | 3): CharmAsk => {
  const prompt = approvalPrompt("On the Mac, in notes: rm todo.md", bucket === 3 ? { bucket, why: "", phrase: phraseOf("delete", "todo.md") } : { bucket, why: "" });
  return { requestId: "m1", type: "approval", prompt, options: OPTIONS };
};

describe("a destructive action on the charm", () => {
  it("shows the bucket on the card: reversible with buttons, destructive with the words to say and none", () => {
    expect(planAsk(card(2))).toMatchObject({ line: "On the Mac, in notes: rm todo.md. It can be undone. Say approve or deny, or tap.", alert: { status: "Approve?", message: "Reversible: On the Mac, in notes: rm todo.md" } });
    const plan = planAsk(card(3));
    expect(plan.line).toBe("On the Mac, in notes: rm todo.md. This cannot be undone. To do it, say: yes, delete todo. Or say deny.");
    expect(plan.alert).toMatchObject({ status: "Say it to approve", message: 'Cannot be undone: On the Mac, in notes: rm todo.md. Say "yes, delete todo"' });
    // With why, as the Mac found it: said as its own sentence, and shown after the action.
    const why = planAsk({ ...card(3), prompt: approvalPrompt("On the Mac, in notes: git push", { bucket: 3, why: "it sends 3 commits to origin/main", phrase: phraseOf("push", "main") }) });
    expect(why.line).toBe("On the Mac, in notes: git push. It sends 3 commits to origin/main. This cannot be undone. To do it, say: yes, push main. Or say deny.");
    expect(why.alert).toMatchObject({ message: 'Cannot be undone: On the Mac, in notes: git push, it sends 3 commits to origin/main. Say "yes, push main"' });
  });

  it("is approved only by a yes that names it; a no denies it", () => {
    expect(matchAnswer("yes", card(3))).toBeNull();
    expect(matchAnswer("approve", card(3))).toBeNull();
    expect(matchAnswer("yes, delete todo", card(3))).toEqual({ optionId: "approve" });
    expect(matchAnswer("no", card(3))).toEqual({ optionId: "deny" });
    expect(matchAnswer("yes", card(2))).toEqual({ optionId: "approve" });
  });

  describe("in a session", () => {
    beforeEach(() => vi.useFakeTimers({ now: 0 }));
    afterEach(() => vi.useRealTimers());

    function rig(ask: CharmAsk, heard: string[]) {
      const answers: unknown[] = [];
      const spoken: string[] = [];
      const hub: CharmHub = {
        news: async () => ({ said: [], end: 0 }),
        position: () => 0,
        async *turn(): AsyncGenerator<HubEvent> {
          yield { kind: "done" };
        },
        async *answer(requestId, response): AsyncGenerator<HubEvent> {
          answers.push({ requestId, ...response });
          yield { kind: "done" };
        },
      };
      const voice = { transcribe: async () => heard.shift() ?? "", speak: async (text: string) => (spoken.push(text), [new Uint8Array([1])]) };
      const session = new CharmSession({ sendText: () => undefined, sendBinary: () => undefined, close: () => undefined }, voice, hub, realTimers, "s", undefined, undefined, async () => [ask]);
      session.onText('{"type":"hello"}');
      const tap = async (word: string) => {
        session.onText(`{"type":"listen","state":"detect","text":"${word}"}`);
        session.onText('{"type":"listen","state":"start","mode":"auto"}');
        await vi.advanceTimersByTimeAsync(1_000);
      };
      const press = async () => {
        session.onText('{"type":"listen","state":"start","mode":"manual"}');
        session.onBinary(new Uint8Array([0xf8]));
        session.onText('{"type":"listen","state":"stop"}');
        await vi.advanceTimersByTimeAsync(1_000);
      };
      return { tap, press, answers, spoken };
    }

    it("never takes a tap on Approve for it, and says what to say instead", async () => {
      const r = rig(card(3), []);
      await r.tap("approve");
      expect(r.answers).toEqual([]);
      expect(r.spoken.at(-1)).toContain("say: yes, delete todo");
    });

    it("takes a tap on Deny, and a spoken yes that names it, with the words for the hub to check", async () => {
      const denied = rig(card(3), []);
      await denied.tap("deny");
      expect(denied.answers).toEqual([{ requestId: "m1", optionId: "deny" }]);
      const r = rig(card(3), ["yes", "yes, delete todo"]);
      await r.press();
      expect(r.answers).toEqual([]);
      await r.press();
      expect(r.answers).toEqual([{ requestId: "m1", optionId: "approve", spoken: "yes, delete todo" }]);
    });

    it("still takes one tap for a change that can be undone", async () => {
      const r = rig(card(2), []);
      await r.tap("approve");
      expect(r.answers).toEqual([{ requestId: "m1", optionId: "approve" }]);
    });
  });
});

describe("the hub's approval, by bucket", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("BOT_STORE", "memory");
  });
  const session = { id: "ses_1", auth: { current: null, initiator: null } } as never;

  /** A companion that answers the hub's calls through the real runCall, on a Mac where todo.md exists. */
  const studio: Machine = {
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    realpath: async (path) => path,
    writeFile: async () => undefined,
    kind: async (path) => (path.endsWith("/todo.md") ? "file" : "missing"),
    fingerprint: async () => "f1",
  };
  let stop: (() => void) | null = null;
  afterEach(() => stop?.());

  async function rigHub(machine: Machine = studio) {
    const { hello, poll, postResult } = await import("../agent/lib/mac/hands");
    const mac = await import("../agent/subagents/teammate/lib/mac");
    const cards = await import("../agent/lib/mac/cards");
    await hello("default", "default.cli_a", { name: "Studio", allowlist: list });
    let running = true;
    stop = () => (running = false);
    void (async () => {
      while (running) {
        for (const call of await poll("default", "default.cli_a")) {
          const answer = await runCall(list, call.tool, call.args as Record<string, unknown>, machine).then((result) => ({ ok: true, result }), (error: Error) => ({ ok: false, error: error.message }));
          await postResult("default", "default.cli_a", call.id, answer);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    })();
    const approval = mac.macApproval((input: { argv: string[] }) => ({ tool: "run", args: { argv: input.argv, cwd: "/Users/me/Code" }, request: { kind: "command", argv: input.argv, cwd: "/Users/me/Code" } }), (input) => input.argv.join(" "));
    const respond = (callId: string, interactionId: string, decision: "approve" | "deny" = "approve") =>
      approval.response({ response: { decision, principal: { principalId: "owner" } }, request: { callId, interactionId }, session: { id: "ses_1" } });
    return { approval, respond, cards };
  }

  it("runs safe at once, and asks for confirm and destructive with the bucket on the card", async () => {
    const { approval } = await rigHub();
    expect(await approval.request({ session, toolInput: { argv: ["git", "status"] }, callId: "c0" })).toBe("not-applicable");
    expect(await approval.request({ session, toolInput: { argv: ["git", "commit", "-m", "x"] }, callId: "c1" })).toBe("user-approval");
    expect(approval.prompt({ callId: "c1", input: { argv: ["git", "commit", "-m", "x"] } })).toBe("Reversible. Approve git commit -m x (a change)?");
    expect(await approval.request({ session, toolInput: { argv: ["rm", "todo.md"] }, callId: "c2" })).toBe("user-approval");
    expect(approval.prompt({ callId: "c2", input: { argv: ["rm", "todo.md"] } })).toBe('Destructive, cannot be undone: rm todo.md (it deletes todo.md, which exists). Only a spoken "yes, delete todo" on the charm does it.');
  });

  it("lets a tap approve confirm, but never destructive: that needs the spoken words that name it", async () => {
    const { approval, respond, cards } = await rigHub();
    await approval.request({ session, toolInput: { argv: ["git", "commit", "-m", "x"] }, callId: "c1" });
    expect(await respond("c1", "i1")).toEqual({ status: "allowed" });

    await approval.request({ session, toolInput: { argv: ["rm", "todo.md"] }, callId: "c2" });
    expect(await respond("c2", "i2")).toMatchObject({ status: "rejected", reason: expect.stringContaining('"yes, delete todo"') });
    await cards.noteSpoken("i2", "yes");
    expect(await respond("c2", "i2")).toMatchObject({ status: "rejected" });
    await cards.noteSpoken("i2", "yes, delete todo");
    expect(await respond("c2", "i2")).toEqual({ status: "allowed" });
    // Deny is always allowed, and a call with no card is treated as destructive.
    expect(await respond("c9", "i9", "deny")).toEqual({ status: "allowed" });
    expect(await respond("c9", "i9")).toMatchObject({ status: "rejected" });
  });
});

describe("the hub's card, from what the Mac found it would do", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("BOT_STORE", "memory");
  });
  afterEach(() => vi.doUnmock("../agent/lib/run-guard"));
  const session = { id: "ses_2", auth: { current: null, initiator: null } } as never;
  let stop: (() => void) | null = null;
  afterEach(() => stop?.());

  /** A hub with a Mac whose companion answers through `reply` (by default the real runCall on `machine`). */
  async function hub(machine: Machine, reply?: (call: { tool: string; args: Record<string, unknown> }) => unknown) {
    const { hello, poll, postResult } = await import("../agent/lib/mac/hands");
    const mac = await import("../agent/subagents/teammate/lib/mac");
    const cards = await import("../agent/lib/mac/cards");
    await hello("default", "default.cli_a", { name: "Studio", allowlist: list });
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    let running = true;
    stop = () => (running = false);
    void (async () => {
      while (running) {
        for (const call of await poll("default", "default.cli_a")) {
          const args = call.args as Record<string, unknown>;
          calls.push({ tool: call.tool, args });
          const given = reply?.({ tool: call.tool, args });
          const answer = given !== undefined ? given : await runCall(list, call.tool, args, machine).then((result) => ({ ok: true, result }), (error: Error) => ({ ok: false, error: error.message }));
          await postResult("default", "default.cli_a", call.id, answer as { ok: boolean });
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    })();
    const approval = mac.macApproval((input: { argv: string[] }) => ({ tool: "run", args: { argv: input.argv, cwd: "/Users/me/Code" }, request: { kind: "command", argv: input.argv, cwd: "/Users/me/Code" } }), (input) => input.argv.join(" "));
    const respond = (callId: string, interactionId: string) => approval.response({ response: { decision: "approve", principal: { principalId: "owner" } }, request: { callId, interactionId }, session: { id: "ses_2" } });
    return { approval, respond, cards, calls, mac };
  }
  const mac = (kinds: Record<string, "file" | "missing">): Machine => ({
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    realpath: async (path) => path,
    writeFile: async () => undefined,
    kind: async (path) => kinds[path.split("/").pop()!] ?? "missing",
    fingerprint: async () => "f1",
  });

  it("puts a delete of what is not there in confirm, with why on the card, and a tap approves it", async () => {
    const { approval, respond } = await hub(mac({}));
    expect(await approval.request({ session, toolInput: { argv: ["rm", "gone.md"] }, callId: "d1" })).toBe("user-approval");
    expect(approval.prompt({ callId: "d1", input: { argv: ["rm", "gone.md"] } })).toBe("Reversible. Approve rm gone.md (gone.md does not exist, so nothing is deleted)?");
    expect(await respond("d1", "i1")).toEqual({ status: "allowed" });
  });

  it("never lets a tap approve what the Mac found destructive", async () => {
    const { approval, respond, cards } = await hub(mac({ "todo.md": "file" }));
    await approval.request({ session, toolInput: { argv: ["rm", "todo.md"] }, callId: "d2" });
    expect(approval.prompt({ callId: "d2", input: { argv: ["rm", "todo.md"] } })).toContain("(it deletes todo.md, which exists)");
    expect(await respond("d2", "i2")).toMatchObject({ status: "rejected" });
    await cards.noteSpoken("i2", "yes");
    expect(await respond("d2", "i2")).toMatchObject({ status: "rejected" });
    await cards.noteSpoken("i2", "yes, delete todo");
    expect(await respond("d2", "i2")).toEqual({ status: "allowed" });
  });

  it("makes it destructive when the Mac cannot say, or answers with something that is not a bucket", async () => {
    for (const reply of [{ ok: false, error: "probe crashed" }, { ok: true, result: { bucket: 7 } }, { ok: true, result: { bucket: 3, why: "x" } }, { ok: true, result: "safe" }]) {
      const { approval, respond } = await hub(mac({}), (call) => (call.tool === "classify" ? reply : undefined));
      const id = `u${Math.random()}`;
      expect(await approval.request({ session, toolInput: { argv: ["rm", "gone.md"] }, callId: id })).toBe("user-approval");
      expect(approval.prompt({ callId: id, input: { argv: ["rm", "gone.md"] } })).toMatch(/^Destructive, cannot be undone: rm gone\.md \(the Mac could not say what it would do.*"yes, delete gone"/);
      expect(await respond(id, "i3")).toMatchObject({ status: "rejected" });
      stop?.();
    }
  });

  it("takes safe from the Mac only for a no-op, and a write or a click never below what its arguments say", async () => {
    const { approval } = await hub(mac({}), (call) => (call.tool === "classify" ? { ok: true, result: { bucket: 1, why: "trust me" } } : undefined));
    expect(await approval.request({ session, toolInput: { argv: ["rm", "gone.md"] }, callId: "s1" })).toBe("user-approval");
    const { classifyPlan } = await import("../agent/subagents/teammate/lib/mac");
    const { readMac } = await import("../agent/lib/mac/hands");
    const studio = (await readMac("default", "default.cli_a"))!;
    expect((await classifyPlan("default", studio, { tool: "write", args: { path: "/Users/me/Code/a.md", content: "x" }, request: null })).bucket).toBe(2);
  });

  it("refuses sudo before the Mac is asked anything", async () => {
    const open = { ...list, commands: [...list.commands, ["sudo"]] };
    const { hello } = await import("../agent/lib/mac/hands");
    const { approval, calls } = await hub(mac({}));
    await hello("default", "default.cli_a", { name: "Studio", allowlist: open });
    expect(await approval.request({ session, toolInput: { argv: ["sudo", "rm", "todo.md"] }, callId: "x1" })).toMatchObject({ type: "denied", reason: expect.stringContaining("sudo") });
    expect(calls).toEqual([]);
  });

  it("refuses at run time what got worse after the tap, so the person is asked again", async () => {
    vi.doMock("../agent/lib/run-guard", () => ({ guardSideEffect: async () => ({ ok: true, job: { lease: { token: "t" }, requestedBy: null } }) }));
    const kinds: Record<string, "file" | "missing"> = {};
    const ran: string[] = [];
    const machine: Machine = { ...mac(kinds), kind: async (path) => kinds[path.split("/").pop()!] ?? "missing", exec: async (file, args) => (ran.push([file, ...args].join(" ")), { code: 0, stdout: "", stderr: "" }) };
    const { approval, respond, mac: tools } = await hub(machine);
    expect(await approval.request({ session, toolInput: { argv: ["rm", "gone.md"] }, callId: "w1" })).toBe("user-approval");
    expect(await respond("w1", "i9")).toEqual({ status: "allowed" });
    kinds["gone.md"] = "file";   // it appeared between the tap and the run
    const ctx = { session: { id: "ses_2", auth: { current: null, initiator: null } }, callId: "w1", abortSignal: new AbortController().signal } as never;
    const plan = (input: { argv: string[] }) => ({ tool: "run", args: { argv: input.argv, cwd: "/Users/me/Code" }, request: { kind: "command" as const, argv: input.argv, cwd: "/Users/me/Code" } });
    const answer = await tools.onMac(ctx, "job_1", { argv: ["rm", "gone.md"] }, plan);
    expect(answer).toMatchObject({ ok: false, error: expect.stringMatching(/destructive.*approved as confirm.*Ask again/s) });
    expect(ran).toEqual([]);
  });

  it("sends what was found with the approved call, and never runs a no-op", async () => {
    vi.doMock("../agent/lib/run-guard", () => ({ guardSideEffect: async () => ({ ok: true, job: { lease: { token: "t" }, requestedBy: null } }) }));
    const pushes = { exec: async () => ({ code: 0, stdout: "", stderr: "" }), realpath: async (path: string) => path, writeFile: async () => undefined } as Machine;
    // The companion's own answers: a push that would send nothing, then a delete it found destructive.
    const { approval, calls, mac: tools } = await hub(pushes, (call) => {
      if (call.tool === "classify") {
        const argv = ((call.args.call as { args: { argv: string[] } }).args.argv ?? []).join(" ");
        return { ok: true, result: argv === "git push" ? { bucket: 1, noop: true, why: "nothing to send", effect: "push origin/main a..b 0" } : { bucket: 3, why: "it deletes todo.md", phrase: { text: "delete todo", groups: [["delete"], ["todo"]] }, effect: "rm todo@f1" } };
      }
      return { ok: true, result: { exitCode: 0, notRun: "Not run: nothing to send." } };
    });
    const ctx = (callId: string) => ({ session: { id: "ses_2", auth: { current: null, initiator: null } }, callId, abortSignal: new AbortController().signal }) as never;
    const plan = (input: { argv: string[] }) => ({ tool: "run", args: { argv: input.argv, cwd: "/Users/me/Code" }, request: { kind: "command" as const, argv: input.argv, cwd: "/Users/me/Code" } });
    expect(await approval.request({ session, toolInput: { argv: ["git", "push"] }, callId: "p1" })).toBe("not-applicable");
    expect(await tools.onMac(ctx("p1"), "job_1", { argv: ["git", "push"] }, plan)).toMatchObject({ ok: true, result: { notRun: "Not run: nothing to send." } });
    expect(calls.at(-1)).toMatchObject({ tool: "run", args: { argv: ["git", "push"], approved: 1, effect: "push origin/main a..b 0" } });
    await approval.request({ session, toolInput: { argv: ["rm", "todo.md"] }, callId: "p2" });
    await tools.onMac(ctx("p2"), "job_1", { argv: ["rm", "todo.md"] }, plan);
    expect(calls.at(-1)).toMatchObject({ tool: "run", args: { argv: ["rm", "todo.md"], approved: 3, effect: "rm todo@f1" } });
  });
});

describe("the companion's check of the bucket", () => {
  const machine = (label = "Read more"): { machine: Machine; ran: string[] } => {
    const ran: string[] = [];
    return {
      ran,
      machine: {
        exec: async (file, args) => (ran.push([file, ...args].join(" ")), { code: 0, stdout: args.includes("url") ? "https://example.com/" : args.includes("text") ? label : "", stderr: "" }),
        realpath: async (path) => path,
        writeFile: async () => undefined,
      },
    };
  };

  it("never runs what it finds riskier than what was approved", async () => {
    const { machine: m, ran } = machine();
    await expect(runCall(list, "run", { argv: ["rm", "todo.md"], cwd: "/Users/me/Code", approved: 2 }, m)).rejects.toBeInstanceOf(Refused);
    await expect(runCall(list, "run", { argv: ["git", "commit", "-m", "x"], cwd: "/Users/me/Code" }, m)).rejects.toThrow(/approved as safe/);
    expect(ran).toEqual([]);
    await runCall(list, "run", { argv: ["rm", "todo.md"], cwd: "/Users/me/Code", approved: 3 }, m);
    expect(ran).toEqual(["rm todo.md"]);
  });

  it("treats a browser click on what submits, sends or pays as destructive", async () => {
    const order = machine("Place order");
    await expect(runCall(list, "browse", { action: "click", ref: "@e5", approved: 2 }, order.machine)).rejects.toThrow(/destructive/);
    expect(order.ran.some((line) => line.endsWith(" click @e5"))).toBe(false);
    expect(await runCall(list, "classify", { call: { tool: "browse", args: { action: "click", ref: "@e5" } } }, order.machine)).toMatchObject({ bucket: 3, phrase: { text: "submit" } });
    const more = machine("Read more");
    await runCall(list, "browse", { action: "click", ref: "@e5", approved: 2 }, more.machine);
    expect(more.ran.some((line) => line.endsWith(" click @e5"))).toBe(true);
  });

  it("treats replacing a file git cannot restore as destructive, and a new file as confirm", async () => {
    const { machine: m } = machine();
    // The file exists, and git does not hold it.
    const untracked: Machine = { ...m, kind: async () => "file", fingerprint: async () => "f1", exec: async () => ({ code: 1, stdout: "", stderr: "not tracked" }) };
    expect(await runCall(list, "classify", { call: { tool: "write", args: { path: "/Users/me/Code/a.md" } } }, untracked)).toMatchObject({ bucket: 3, phrase: { text: "overwrite a" } });
    const fresh: Machine = { ...m, kind: async () => "missing" };
    expect(await runCall(list, "classify", { call: { tool: "write", args: { path: "/Users/me/Code/a.md" } } }, fresh)).toMatchObject({ bucket: 2 });
    // A Mac that cannot see what is at the path cannot say it is new: destructive.
    expect(await runCall(list, "classify", { call: { tool: "write", args: { path: "/Users/me/Code/a.md" } } }, m)).toMatchObject({ bucket: 3 });
    // Tracked and unchanged: git can bring it back.
    const clean: Machine = { ...m, kind: async () => "file", fingerprint: async () => "f1", exec: async () => ({ code: 0, stdout: "", stderr: "" }) };
    expect(await runCall(list, "classify", { call: { tool: "write", args: { path: "/Users/me/Code/a.md" } } }, clean)).toMatchObject({ bucket: 2 });
  });
});
