import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import { attachCharm, prepareCharm } from "../agent/lib/charm/gateway";

/** The charm's gateway glue (plan C4): session tokens, and a ws socket wired to a session. */
function hub(status = 200) {
  const calls: { url: string; auth: string | null; bypass: string | null }[] = [];
  let minted = 0;
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ url, auth: headers.get("authorization"), bypass: headers.get("x-vercel-protection-bypass") });
    if (status !== 200) return new Response(null, { status });
    minted += 1;
    return Response.json({ room: "charm", token: `api-${minted}`, expiresIn: 61 });
  }) as typeof fetch;
  return { calls, fetcher };
}

describe("prepareCharm", () => {
  it("trades the board's token for a session, and renews the API token before it runs out", async () => {
    const { calls, fetcher } = hub();
    const prepared = (await prepareCharm({ hubBase: "http://hub/", deviceToken: "bdv.x", headers: { "x-vercel-protection-bypass": "b" }, fetcher }))!;
    expect(prepared.room).toBe("charm");
    expect(calls[0]).toEqual({ url: "http://hub/bot/v1/charm/session", auth: "Bearer bdv.x", bypass: "b" });
    // 61 s tokens are renewed a minute early, so the next ask renews.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await prepared.token()).toBe("api-2");
  });

  it("refuses a board the hub does not accept", async () => {
    expect(await prepareCharm({ hubBase: "http://hub", deviceToken: "bad", fetcher: hub(401).fetcher })).toBeNull();
  });
});

describe("attachCharm", () => {
  it("passes text and binary frames to the session, and answers the device's hello", async () => {
    const { fetcher } = hub();
    const prepared = (await prepareCharm({ hubBase: "http://hub", deviceToken: "bdv.x", fetcher }))!;
    const sent: unknown[] = [];
    const ws = Object.assign(new EventEmitter(), { send: (data: unknown) => sent.push(data), close: () => undefined });
    const session = attachCharm(ws as never, prepared, fetcher);
    ws.emit("message", Buffer.from(JSON.stringify({ type: "hello", version: 1 })), false);
    expect(JSON.parse(String(sent[0]))).toMatchObject({ type: "hello", audio_params: { sample_rate: 24000 } });
    ws.emit("message", Buffer.from('{"type":"listen","state":"start","mode":"manual"}'), false);
    ws.emit("message", Buffer.from([0xf8, 1]), true);
    expect(session.state).toBe("listening");
    ws.emit("close");
    expect(session.state).toBe("closed");
  });

  it("tells a returning charm what HQ said while it was away, then moves its place to the end", async () => {
    const heard: unknown[] = [];
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      const path = url.replace("http://hub", "");
      if (path === "/bot/v1/charm/session") return Response.json({ room: "charm", token: "api", expiresIn: 900, heard: 5 });
      if (path === "/bot/v1/charm/heard") return heard.push(JSON.parse(String(init.body))), Response.json({});
      if (path.endsWith("/length")) return Response.json({ length: 9 });
      const lines = [
        { type: "content.completed", cursor: 7, data: { kind: "reasoning", value: "thinking" } },
        { type: "content.completed", cursor: 9, data: { kind: "text", value: "Your report on the Q3 numbers is ready in the console." } },
      ];
      return new Response(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    }) as typeof fetch;
    const prepared = (await prepareCharm({ hubBase: "http://hub", deviceToken: "bdv.x", fetcher }))!;
    expect(prepared.heard).toBe(5);
    const sent: string[] = [];
    const ws = Object.assign(new EventEmitter(), { send: (data: unknown) => sent.push(String(data)), close: () => undefined });
    attachCharm(ws as never, prepared, fetcher);
    ws.emit("message", Buffer.from('{"type":"hello"}'), false);
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    expect(sent.map((s) => JSON.parse(s)).find((m) => m.type === "alert")).toMatchObject({ status: "While you were away", message: "Your report on the Q3 numbers is ready in the console.", emotion: "happy" });
    expect(heard).toEqual([{ cursor: 9 }]);
  });

  it("says once, on its return, that an old Mac request ran out instead of asking it", async () => {
    const fetcher = (async (url: string) => {
      const path = url.replace("http://hub", "");
      if (path === "/bot/v1/charm/session") return Response.json({ room: "charm", token: "api", expiresIn: 900, heard: 9 });
      if (path === "/bot/v1/charm/heard") return Response.json({});
      if (path.endsWith("/length")) return Response.json({ length: 9, pending: [], expired: ["Not known to eve: On the Mac, in /: osascript -e x. Approve?"] });
      return new Response("");
    }) as typeof fetch;
    const prepared = (await prepareCharm({ hubBase: "http://hub", deviceToken: "bdv.x", fetcher }))!;
    const sent: string[] = [];
    const ws = Object.assign(new EventEmitter(), { send: (data: unknown) => sent.push(String(data)), close: () => undefined });
    attachCharm(ws as never, prepared, fetcher);
    ws.emit("message", Buffer.from('{"type":"hello"}'), false);
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    expect(sent.map((s) => JSON.parse(s)).filter((m) => m.type === "alert")).toMatchObject([{ type: "alert", status: "Cancelled", message: "An old Mac request waited too long, so I didn't do it.", emotion: "sad" }]);
  });

  it("asks a charm with MCP how it is, and passes its battery to the hub", async () => {
    const batteries: unknown[] = [];
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      const path = url.replace("http://hub", "");
      if (path === "/bot/v1/charm/session") return Response.json({ room: "charm", token: "api", expiresIn: 900, heard: 9 });
      if (path === "/bot/v1/charm/battery") return batteries.push(JSON.parse(String(init.body))), Response.json({ ok: true });
      if (path.endsWith("/length")) return Response.json({ length: 9 });
      return new Response("");
    }) as typeof fetch;
    const prepared = (await prepareCharm({ hubBase: "http://hub", deviceToken: "bdv.x", fetcher }))!;
    const sent: string[] = [];
    const ws = Object.assign(new EventEmitter(), { send: (data: unknown) => sent.push(String(data)), close: () => undefined });
    const session = attachCharm(ws as never, prepared, fetcher);
    ws.emit("message", Buffer.from('{"type":"hello","features":{"mcp":true}}'), false);
    const calls = sent.map((s) => JSON.parse(s)).filter((m) => m.type === "mcp").map((m) => m.payload.params.name);
    expect(calls).toEqual(["self.screen.set_theme", "self.get_device_status"]);
    const status = JSON.stringify({ battery: { level: 83.6, charging: true } });
    ws.emit("message", Buffer.from(JSON.stringify({ type: "mcp", payload: { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: status }] } } })), false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(batteries).toEqual([{ level: 84, charging: true }]);
    expect(session.state).toBe("idle");
  });

  it("says hello on a new charm's first session, and not after", async () => {
    const statuses = async (heard: number | null, first: boolean) => {
      const fetcher = (async (url: string) => {
        const path = url.replace("http://hub", "");
        if (path === "/bot/v1/charm/session") return Response.json({ room: "charm", token: "api", expiresIn: 900, heard, first });
        if (path.endsWith("/length")) return Response.json({ length: 3 });
        return path === "/bot/v1/charm/heard" ? Response.json({}) : new Response("");
      }) as typeof fetch;
      const prepared = (await prepareCharm({ hubBase: "http://hub", deviceToken: "bdv.x", fetcher }))!;
      const sent: string[] = [];
      const ws = Object.assign(new EventEmitter(), { send: (data: unknown) => sent.push(String(data)), close: () => undefined });
      attachCharm(ws as never, prepared, fetcher);
      ws.emit("message", Buffer.from('{"type":"hello"}'), false);
      await new Promise((resolve) => setTimeout(resolve, 1_600));
      return sent.map((s) => JSON.parse(s)).filter((m) => m.type === "alert").map((m) => m.status);
    };
    expect(await statuses(null, true)).toEqual(["Hello"]);
    expect(await statuses(null, false)).toEqual([]);   // its room started over: not a new charm
    expect(await statuses(3, false)).toEqual([]);
  });
});
