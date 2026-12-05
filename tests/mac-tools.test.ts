import { beforeEach, describe, expect, it, vi } from "vitest";

/** The Bots' mac_* tools (plan M3.1, M3.4): refused outside the allowlist with no card, free for a read, asked for a change. */
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
});

const session = { id: "ses_1", auth: { current: null, initiator: null } } as never;
const allowlist = { apps: ["Notes"], commands: [["git", "commit"]], reads: [["git", "status"]], writeFolders: ["/Users/me/Code"] };

async function tools() {
  const { hello } = await import("../agent/lib/mac/hands");
  const mac = await import("../agent/subagents/teammate/lib/mac");
  const { isRead } = await import("../agent/lib/mac/allowlist");
  const run = mac.macApproval((input: { argv: string[]; cwd: string }, list) => ({ tool: "run", args: input, request: { kind: "command", argv: input.argv, cwd: input.cwd }, change: !isRead(list, input.argv) }));
  const ask = (argv: string[], cwd = "/Users/me/Code/app") => run.request({ session, toolInput: { argv, cwd } });
  return { hello, ask, mac };
}

describe("the mac tools' approval", () => {
  it("refuses plainly when no Mac is online", async () => {
    const { ask } = await tools();
    expect(await ask(["git", "status"])).toMatchObject({ type: "denied", reason: expect.stringContaining("No Mac is paired") });
  });

  it("runs a read at once, asks a person for a change, and refuses the unlisted without a card", async () => {
    const { hello, ask } = await tools();
    await hello("default", "default.cli_a", { name: "Studio", allowlist });
    expect(await ask(["git", "status", "--short"])).toBe("not-applicable");
    expect(await ask(["git", "commit", "-m", "Fix"])).toBe("user-approval");
    expect(await ask(["git", "push"])).toMatchObject({ type: "denied", reason: expect.stringContaining("not on this Mac's allowlist") });
    expect(await ask(["git", "commit", "-m", "x"], "/Users/me/.ssh")).toMatchObject({ type: "denied" });
  });

  it("names the Mac in a Bot's brief, with what it allows", async () => {
    const { hello } = await tools();
    const mac = (await hello("default", "default.cli_a", { name: "Studio", allowlist }))!;
    const { describeMac } = await import("../agent/lib/brief");
    expect(describeMac(mac)).toContain('mac: "Studio", the owner\'s own Mac');
    expect(describeMac(mac)).toContain("commands that only look: git status; that change: git commit");
  });
});
