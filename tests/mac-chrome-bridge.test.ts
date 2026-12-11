import { afterEach, describe, expect, it } from "vitest";

import { startChromeBridge, type ChromeBridge } from "../companion/chrome-bridge";

const TOKEN = "eve-chrome-test-token-0123456789abcdef";

describe("chrome bridge HTTP server", () => {
  const bridges: ChromeBridge[] = [];

  afterEach(async () => {
    while (bridges.length > 0) {
      const bridge = bridges.pop()!;
      await bridge.close();
    }
  });

  const boot = async (opts?: { holdMs?: number }) => {
    const bridge = await startChromeBridge({ port: 0, token: TOKEN, holdMs: opts?.holdMs ?? 15_000 });
    bridges.push(bridge);
    return bridge;
  };

  it("refuses missing or wrong tokens with 401 and wrong methods with 405", async () => {
    const bridge = await boot({ holdMs: 50 });

    const unauth = await fetch(`${bridge.url}/next`);
    expect(unauth.status).toBe(401);

    const badToken = await fetch(`${bridge.url}/next`, { headers: { "x-eve-token": "nope" } });
    expect(badToken.status).toBe(401);

    const wrongMethodNext = await fetch(`${bridge.url}/next`, {
      method: "POST",
      headers: { "x-eve-token": TOKEN },
      body: "{}",
    });
    expect(wrongMethodNext.status).toBe(405);

    const wrongMethodResult = await fetch(`${bridge.url}/result/abc`, {
      method: "GET",
      headers: { "x-eve-token": TOKEN },
    });
    expect(wrongMethodResult.status).toBe(405);
  });

  it("wakes a held /next immediately over HTTP and completes a full command round-trip", async () => {
    const bridge = await boot({ holdMs: 15_000 });
    expect(bridge.connected()).toBe(false);

    const started = Date.now();
    const nextResPromise = fetch(`${bridge.url}/next`, { headers: { "x-eve-token": TOKEN } });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bridge.connected()).toBe(true);

    const resultPromise = bridge.send("click", { tabId: 9, ref: "e12" }, 5_000);
    const nextRes = await nextResPromise;
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(nextRes.status).toBe(200);

    const payload = (await nextRes.json()) as { commands: { id: string; op: string; args: Record<string, unknown> }[] };
    expect(payload.commands).toHaveLength(1);
    const cmd = payload.commands[0]!;
    expect(cmd.op).toBe("click");
    expect(cmd.args).toEqual({ tabId: 9, ref: "e12" });

    const postRes = await fetch(`${bridge.url}/result/${encodeURIComponent(cmd.id)}`, {
      method: "POST",
      headers: { "x-eve-token": TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ ok: true, result: { blocked: true, method: "POST", url: "https://bank.example.com/transfer" } }),
    });
    expect(postRes.status).toBe(200);

    await expect(resultPromise).resolves.toEqual({
      blocked: true,
      method: "POST",
      url: "https://bank.example.com/transfer",
    });
  });

  it("propagates extension errors and command timeouts cleanly", async () => {
    const bridge = await boot({ holdMs: 500 });

    const errSend = bridge.send("read", { tabId: 99 }, 5_000);
    const errAssertion = expect(errSend).rejects.toThrow(/not in the "eve" tab group/);
    const next1 = await fetch(`${bridge.url}/next`, { headers: { "x-eve-token": TOKEN } });
    const { commands: cmds1 } = (await next1.json()) as { commands: { id: string }[] };
    await fetch(`${bridge.url}/result/${cmds1[0]!.id}`, {
      method: "POST",
      headers: { "x-eve-token": TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ ok: false, error: 'Tab 99 is not in the "eve" tab group.' }),
    });
    await errAssertion;

    await expect(bridge.send("wait", { tabId: 1, ms: 5000 }, 50)).rejects.toThrow(/timed out/i);
  });

  it("returns an empty command list when a held /next expires", async () => {
    const bridge = await boot({ holdMs: 60 });
    const started = Date.now();
    const res = await fetch(`${bridge.url}/next`, { headers: { "x-eve-token": TOKEN } });
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    expect(await res.json()).toEqual({ commands: [] });
  });

  it("does not lose queued commands if a held /next client disconnects early", async () => {
    const bridge = await boot({ holdMs: 15_000 });
    const ac = new AbortController();
    const abortedPoll = fetch(`${bridge.url}/next`, { headers: { "x-eve-token": TOKEN }, signal: ac.signal }).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 30));
    ac.abort();
    await abortedPoll;
    await new Promise((resolve) => setTimeout(resolve, 30));

    const sendPromise = bridge.send("tabs", {}, 5_000);
    const nextRes = await fetch(`${bridge.url}/next`, { headers: { "x-eve-token": TOKEN } });
    const { commands } = (await nextRes.json()) as { commands: { id: string; op: string }[] };
    expect(commands).toHaveLength(1);
    expect(commands[0]!.op).toBe("tabs");

    await fetch(`${bridge.url}/result/${commands[0]!.id}`, {
      method: "POST",
      headers: { "x-eve-token": TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ ok: true, result: { tabs: [] } }),
    });
    await expect(sendPromise).resolves.toEqual({ tabs: [] });
  });
});
