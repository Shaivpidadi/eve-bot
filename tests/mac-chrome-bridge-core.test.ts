import { describe, expect, it } from "vitest";

import { createChromeBridgeCore, tokenMatches } from "../companion/chrome-bridge-core";

const TOKEN = "eve-chrome-test-token-0123456789abcdef";

describe("chrome bridge core", () => {
  it("compares tokens in constant time and refuses missing, empty, or wrong tokens", async () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(tokenMatches(TOKEN, `${TOKEN}x`)).toBe(false);
    expect(tokenMatches(TOKEN, TOKEN.slice(0, -1))).toBe(false);
    expect(tokenMatches(TOKEN, "")).toBe(false);
    expect(tokenMatches(TOKEN, null)).toBe(false);
    expect(tokenMatches("", "")).toBe(false);

    const core = createChromeBridgeCore({ token: TOKEN });
    try {
      const noHeader = await core.handleRequest({ method: "GET", path: "/next", token: null });
      expect(noHeader.status).toBe(401);

      const wrong = await core.handleRequest({ method: "GET", path: "/next", token: "wrong-token" });
      expect(wrong.status).toBe(401);

      const postWrong = await core.handleRequest({ method: "POST", path: "/result/abc", token: "wrong", body: '{"ok":true}' });
      expect(postWrong.status).toBe(401);
    } finally {
      core.close();
    }
  });

  it("refuses wrong HTTP methods with 405 and unknown routes with 404", async () => {
    const core = createChromeBridgeCore({ token: TOKEN });
    try {
      const postNext = await core.handleRequest({ method: "POST", path: "/next", token: TOKEN, body: "{}" });
      expect(postNext.status).toBe(405);
      expect(postNext.headers?.allow).toBe("GET");

      const getResult = await core.handleRequest({ method: "GET", path: "/result/cmd-1", token: TOKEN });
      expect(getResult.status).toBe(405);
      expect(getResult.headers?.allow).toBe("POST");

      const unknown = await core.handleRequest({ method: "GET", path: "/other", token: TOKEN });
      expect(unknown.status).toBe(404);
    } finally {
      core.close();
    }
  });

  it("tracks connected() over the 20 s poll window", async () => {
    let clock = 1_000_000;
    const core = createChromeBridgeCore({ token: TOKEN, holdMs: 50, connectedWindowMs: 20_000, now: () => clock });
    try {
      expect(core.connected()).toBe(false);
      await core.poll({ waitMs: 0 });
      expect(core.connected()).toBe(true);
      clock += 19_999;
      expect(core.connected()).toBe(true);
      clock += 2;
      expect(core.connected()).toBe(false);
    } finally {
      core.close();
    }
  });

  it("wakes a held /next immediately when a command is queued and round-trips its result", async () => {
    const core = createChromeBridgeCore({ token: TOKEN, holdMs: 15_000 });
    try {
      const started = Date.now();
      const pollPromise = core.handleRequest({ method: "GET", path: "/next", token: TOKEN });
      expect(core.connected()).toBe(true);

      const sendPromise = core.send("tabs", {}, 5_000);
      const polled = await pollPromise;
      expect(Date.now() - started).toBeLessThan(500);
      expect(polled.status).toBe(200);

      const commands = polled.body.commands as { id: string; op: string; args: Record<string, unknown> }[];
      expect(commands).toHaveLength(1);
      expect(commands[0]!.op).toBe("tabs");

      const posted = await core.handleRequest({
        method: "POST",
        path: `/result/${commands[0]!.id}`,
        token: TOKEN,
        body: JSON.stringify({ ok: true, result: { tabs: [{ id: 7, title: "Inbox", url: "https://mail.example.com", active: true }] } }),
      });
      expect(posted.status).toBe(200);

      await expect(sendPromise).resolves.toEqual({
        tabs: [{ id: 7, title: "Inbox", url: "https://mail.example.com", active: true }],
      });
    } finally {
      core.close();
    }
  });

  it("times out uncompleted commands and rejects late results with 404", async () => {
    const core = createChromeBridgeCore({ token: TOKEN, holdMs: 50 });
    try {
      const sendPromise = core.send("read", { tabId: 4 }, 40);
      const polled = await core.poll({ waitMs: 0 });
      expect(polled.commands).toHaveLength(1);
      const id = polled.commands[0]!.id;

      await expect(sendPromise).rejects.toThrow(/timed out/i);

      const late = core.submitResult(id, { ok: true, result: { text: "too late" } });
      expect(late.status).toBe(404);
    } finally {
      core.close();
    }
  });
});
