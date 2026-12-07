import { beforeEach, describe, expect, it, vi } from "vitest";

/** A paired Mac from the hub's side (plan M1.2): hello, poll, result, and a Bot's wait. */
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
});

const load = () => import("../agent/lib/mac/hands");
const allowlist = { commands: [["git", "commit"]], reads: [["git", "status"]], writeFolders: ["/Users/me/Code"] };

describe("a paired Mac", () => {
  it("says hello with its allowlist, and is online while it polls", async () => {
    const hands = await load();
    const now = Date.now();
    expect(await hands.hello("default", "default.cli_a", { name: "Studio", allowlist: { commands: "git" } })).toBeNull();
    const mac = await hands.hello("default", "default.cli_a", { name: "Studio", version: "0.1.0", allowlist }, now);
    expect(mac).toMatchObject({ name: "Studio", allowlist: { reads: [["git", "status"]], readFolders: [] } });
    expect(await hands.onlineMac("default", now + 1_000)).toMatchObject({ id: "default.cli_a" });
    expect(await hands.onlineMac("default", now + hands.ONLINE_MS + 1)).toBeNull();
    await hands.poll("default", "default.cli_a", 4, now + hands.ONLINE_MS);
    expect(await hands.onlineMac("default", now + hands.ONLINE_MS + 1)).not.toBeNull();
  });

  it("hands a call to its Mac's poll once, and gives the Bot the answer", async () => {
    const hands = await load();
    const mac = (await hands.hello("default", "default.cli_a", { allowlist }))!;
    const answer = hands.callMac({ workspaceId: "default", mac, tool: "run", args: { argv: ["git", "status"] }, change: false });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await hands.poll("default", "default.cli_b")).toEqual([]);
    const [call] = await hands.poll("default", mac.id);
    expect(call).toMatchObject({ tool: "run", args: { argv: ["git", "status"] }, state: "claimed" });
    expect(await hands.poll("default", mac.id)).toEqual([]);
    expect(await hands.postResult("default", "default.cli_b", call!.id, { ok: true, result: "stolen" })).toBeNull();
    expect(await hands.postResult("default", mac.id, call!.id, { ok: true, result: { stdout: "clean" } })).toMatchObject({ state: "done" });
    expect(await answer).toEqual({ ok: true, result: { stdout: "clean" } });
  });

  it("reports a failure, and gives up on a Mac that never answers", async () => {
    const hands = await load();
    const mac = (await hands.hello("default", "default.cli_a", { allowlist }))!;
    const failing = hands.callMac({ workspaceId: "default", mac, tool: "run", args: {}, change: false });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const [call] = await hands.poll("default", mac.id);
    await hands.postResult("default", mac.id, call!.id, { ok: false, error: "not a git repository" });
    expect(await failing).toEqual({ ok: false, error: "not a git repository" });
    const silent = await hands.callMac({ workspaceId: "default", mac, tool: "run", args: {}, change: false, timeoutMs: 300 });
    expect(silent).toMatchObject({ ok: false, error: expect.stringContaining("did not answer") });
  });
});
