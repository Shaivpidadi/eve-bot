import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

/**
 * The charm's Vercel route (plan C4.1), run the way Vercel's runtime runs it:
 * `upgradeWebSocket` takes the raw socket from the request context Vercel
 * installs at `Symbol.for("@vercel/request-context")`, which this test
 * installs from a real Node server's upgrade event.
 */
const CONTEXT = Symbol.for("@vercel/request-context");

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[CONTEXT];
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function serve(route: (request: Request) => Promise<Response>) {
  const statuses: number[] = [];
  const server = createServer();
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    (globalThis as Record<symbol, unknown>)[CONTEXT] = { get: () => ({ upgradeWebSocket: () => ({ req, socket, head }) }) };
    const headers = new Headers(Object.entries(req.headers).map(([k, v]) => [k, String(v)] as [string, string]));
    void route(new Request(`http://hub.test${req.url}`, { headers })).then((response) => {
      statuses.push(response.status);
      if (response.status !== 204) socket.end(`HTTP/1.1 ${response.status} No\r\n\r\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/charm/v1/ws`, statuses, close: () => server.close() };
}

describe("the charm's Vercel route", () => {
  it("checks the board's token with the hub, upgrades, and answers the device's hello", async () => {
    vi.stubEnv("VERCEL", "1");
    const hubCalls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      hubCalls.push(`${url} ${new Headers(init.headers).get("authorization")}`);
      return Response.json({ room: "charm", token: "api", expiresIn: 900 });
    });
    const { GET } = await import("../src/app/charm/v1/ws/route");
    const server = await serve(GET);
    const ws = new WebSocket(server.url, { headers: { Authorization: "Bearer bdv.acme.dev_1.secret" } });
    const hello = await new Promise<Record<string, unknown>>((resolve, reject) => {
      ws.on("open", () => ws.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket" })));
      ws.on("message", (data) => resolve(JSON.parse(String(data))));
      ws.on("error", reject);
    });
    expect(hello).toMatchObject({ type: "hello", transport: "websocket", audio_params: { sample_rate: 24000, frame_duration: 20 } });
    expect(hubCalls).toEqual(["http://hub.test/bot/v1/charm/session Bearer bdv.acme.dev_1.secret"]);
    ws.close();
    server.close();
  });

  it("gives a refused board no socket, and points a local caller at the socket server", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubGlobal("fetch", async () => new Response(null, { status: 401 }));
    const { GET } = await import("../src/app/charm/v1/ws/route");
    const server = await serve(GET);
    const ws = new WebSocket(server.url, { headers: { Authorization: "Bearer bdv.bad" } });
    const status = await new Promise<number>((resolve) => ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)));
    expect(status).toBe(401);
    server.close();
    vi.stubEnv("VERCEL", "");
    expect((await GET(new Request("http://localhost/charm/v1/ws", { headers: { upgrade: "websocket" } }))).status).toBe(426);
  });
});
