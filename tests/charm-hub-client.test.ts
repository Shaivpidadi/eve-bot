import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { engineName, httpHub } from "../agent/lib/charm/hub-client";
import type { HubEvent } from "../agent/lib/charm/types";

/**
 * The charm's hub client (plan C1.5), replaying a turn a dev server really
 * streamed (fixtures/charm/turn.ndjson: "Now say only the word banana.").
 */
const RECORDED = readFileSync(join(__dirname, "fixtures", "charm", "turn.ndjson"), "utf8").trim().split("\n");
const WORDS = "Now say only the word banana.";

const line = (type: string, data: Record<string, unknown>) => JSON.stringify({ type, data });

function hub(streamLines: string[], options: { chunk?: number; noSessionYet?: number } = {}) {
  const calls: { path: string; method: string; auth: string | null; body?: string }[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const path = url.replace("http://hub/bot/v1/rooms/charm", "");
    calls.push({ path, method: init.method ?? "GET", auth: new Headers(init.headers).get("authorization"), ...(init.body ? { body: String(init.body) } : {}) });
    if (path === "/length") return Response.json({ room: "charm", length: 8 });
    if (path === "/messages") return Response.json({ room: "charm" });
    if ((options.noSessionYet ?? 0) > 0) {
      options.noSessionYet! -= 1;
      return new Response(null, { status: 204 });
    }
    const text = `\n${streamLines.join("\n")}\n`;
    const size = options.chunk ?? text.length;
    const bytes = new TextEncoder().encode(text);
    return new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size)); c.close(); } }));
  }) as typeof fetch;
  return { client: httpHub({ baseUrl: "http://hub/", token: async () => "tok", room: "charm", fetcher }), calls };
}

async function collect(events: AsyncIterable<HubEvent>): Promise<HubEvent[]> {
  const out: HubEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe("httpHub", () => {
  it("asks the hub what still waits in the room, approvals with Approve and Deny", async () => {
    const fetcher = (async () => Response.json({ room: "charm", length: 9, pending: [{ requestId: "i1", kind: "approval", prompt: "Approve On the Mac: git commit?" }, { requestId: "q", kind: "question" }] })) as unknown as typeof fetch;
    const client = httpHub({ baseUrl: "http://hub", token: async () => "tok", room: "charm", fetcher });
    expect(await client.waiting!(new AbortController().signal)).toEqual([
      { requestId: "i1", type: "approval", prompt: "Approve On the Mac: git commit?", options: [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }] },
    ]);
  });

  it("keeps a waiting question's own choices, so a job's sign-off can be answered by voice", async () => {
    const signOff = { requestId: "ask-1", kind: "question", prompt: "HQ finished it but needs you.", options: [{ id: "accept", label: "Approve" }, { id: "revise", label: "Send back" }] };
    // As the room route serves it, from what the room recorded.
    const { pendingToShow } = await import("../agent/lib/roomstate");
    const served = pendingToShow([{ ...signOff, at: "2026-12-07T20:48:40Z" }]);
    const fetcher = (async () => Response.json({ room: "charm", length: 9, pending: served })) as unknown as typeof fetch;
    const client = httpHub({ baseUrl: "http://hub", token: async () => "tok", room: "charm", fetcher });
    const [ask] = await client.waiting!(new AbortController().signal);
    expect(ask).toEqual({ requestId: "ask-1", type: "question", prompt: "HQ finished it but needs you.", options: signOff.options });
    const { matchAnswer } = await import("../agent/lib/charm/asks");
    expect(matchAnswer("Approve.", ask!)).toMatchObject({ optionId: "accept" });
  });

  it("brings news back with the approvals still waiting, not the ones answered", async () => {
    const opened = (id: string, title: string) => line("interaction.opened", { interactionId: id, request: { kind: "approval", prompt: title, title } });
    const { client } = hub([
      line("content.completed", { kind: "text", value: "Atlas is on it." }),
      opened("i1", "Approve Writing TODO.md on the Mac?"),
      line("interaction.settled", { interactionId: "i1" }),
      opened("i2", "Approve On the Mac: git commit?"),
      JSON.stringify({ type: "x", cursor: 8, data: {} }),
    ]);
    expect(await client.news(2, new AbortController().signal)).toEqual({ said: ["Atlas is on it."], end: 8, waiting: [{ requestId: "i2", type: "approval", prompt: "Approve On the Mac: git commit?", title: "Approve On the Mac: git commit?", options: [] }] });
  });


  it("reads the length, sends the words, and follows the stream from there", async () => {
    const { client, calls } = hub(RECORDED, { chunk: 37 });
    expect(await collect(client.turn(WORDS, new AbortController().signal))).toEqual([{ kind: "engine", name: "Claude" }, { kind: "text", delta: "banana" }, { kind: "done" }]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /length", "POST /messages", "GET /stream?startIndex=8"]);
    expect(calls.every((c) => c.auth === "Bearer tok")).toBe(true);
    expect(JSON.parse(calls[1]!.body!)).toEqual({ message: WORDS });
  });

  it("ignores an earlier turn still finishing, and reasoning", async () => {
    const earlier = [line("content.delta", { partId: "p0", kind: "text", delta: "old" }), line("turn.settled", { outcome: "completed" })];
    const ours = [
      line("delivery.consumed", { parts: [{ kind: "text", text: WORDS }] }),
      line("content.delta", { partId: "r", kind: "reasoning", delta: "hmm" }),
      line("content.delta", { partId: "r", delta: "still thinking" }),
      line("content.delta", { partId: "t", kind: "text", delta: "Yes." }),
      line("turn.paused", {}),
    ];
    const { client } = hub([...earlier, "not json", ...ours]);
    expect(await collect(client.turn(WORDS, new AbortController().signal))).toEqual([{ kind: "text", delta: "Yes." }, { kind: "done" }]);
  });

  it("asks an approval an earlier turn waits on, as the words queued behind it start only once it is answered", async () => {
    const earlier = [
      line("call.input", { name: "run_job", kind: "tool" }),
      JSON.stringify({ type: "interaction.opened", cursor: 9, data: { interactionId: "ask-1", request: { kind: "approval", prompt: "Run lsappinfo?", title: "Run lsappinfo?" } } }),
      line("turn.paused", {}),
    ];
    const { client } = hub(earlier);
    const got = await collect(client.turn(WORDS, new AbortController().signal));
    expect(got.map((event) => event.kind)).toEqual(["ask", "done"]);
    expect(got[0]).toMatchObject({ ask: { requestId: "ask-1", prompt: "Run lsappinfo?" } });
  });

  it("names the tool a turn calls, from the first line of its input", async () => {
    const lines = [
      line("delivery.consumed", { parts: [{ kind: "text", text: WORDS }] }),
      line("call.input", { callId: "c1", delta: "", kind: "tool", name: "web_search" }),
      line("call.input", { callId: "c1", delta: "{\"q" }),
      line("call.started", { callId: "c1" }),
      line("turn.settled", { outcome: "completed" }),
    ];
    const { client } = hub(lines);
    expect(await collect(client.turn(WORDS, new AbortController().signal))).toEqual([{ kind: "call", name: "web_search" }, { kind: "call" }, { kind: "done" }]);
  });

  it("waits for a new room's session instead of giving up on its first stream", async () => {
    const { client, calls } = hub(RECORDED, { noSessionYet: 2 });
    expect((await collect(client.turn(WORDS, new AbortController().signal))).at(-1)).toEqual({ kind: "done" });
    expect(calls.filter((c) => c.path.startsWith("/stream")).length).toBe(3);
  });

  it("picks up from the last line seen when the stream ends before the turn, and gives up loudly", async () => {
    const consumed = JSON.stringify({ type: "delivery.consumed", cursor: 9, data: { parts: [{ text: WORDS }] } });
    const cut = hub([consumed], {});
    await expect(collect(cut.client.turn(WORDS, new AbortController().signal))).rejects.toThrow("ended before the reply");
    expect(cut.calls.filter((c) => c.path.startsWith("/stream")).map((c) => c.path)).toEqual(["/stream?startIndex=8", "/stream?startIndex=9", "/stream?startIndex=9", "/stream?startIndex=9"]);
    const never = hub([line("turn.settled", { outcome: "completed" })]);
    await expect(collect(never.client.turn(WORDS, new AbortController().signal))).rejects.toThrow("never showed this turn");
  });

  it("throws for a failed turn or a refused call", async () => {
    const { client } = hub([line("delivery.consumed", { parts: [{ text: WORDS }] }), line("turn.settled", { outcome: "failed" })]);
    await expect(collect(client.turn(WORDS, new AbortController().signal))).rejects.toThrow("The turn failed.");
    const refused = httpHub({ baseUrl: "http://hub", token: async () => "tok", room: "charm", fetcher: (async () => new Response(null, { status: 401 })) as typeof fetch });
    await expect(collect(refused.turn(WORDS, new AbortController().signal))).rejects.toThrow("401");
  });

  it("reports what a turn waits on, and follows it again once answered", async () => {
    const asked = [
      JSON.stringify({ type: "delivery.consumed", cursor: 9, data: { parts: [{ text: WORDS }] } }),
      JSON.stringify({ type: "content.delta", cursor: 10, data: { partId: "a", kind: "text", delta: "Which one?" } }),
      JSON.stringify({ type: "interaction.opened", cursor: 11, data: { interactionId: "ask-1", request: { kind: "question", prompt: "Which calendar?", options: [{ id: "w", label: "Work" }, { id: "h", label: "Home" }, { bad: 1 }] } } }),
      JSON.stringify({ type: "turn.paused", data: {} }),
    ];
    const resumed = [
      JSON.stringify({ type: "interaction.settled", data: { interactionId: "ask-1", outcome: "answered" } }),
      JSON.stringify({ type: "content.delta", cursor: 13, data: { partId: "b", kind: "text", delta: "Work it is." } }),
      JSON.stringify({ type: "turn.settled", data: { outcome: "completed" } }),
    ];
    const calls: string[] = [];
    let streams = 0;
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      const path = url.replace("http://hub/bot/v1/rooms/charm", "");
      calls.push(`${init.method ?? "GET"} ${path}${init.body ? ` ${String(init.body)}` : ""}`);
      if (path === "/length") return Response.json({ length: 8 });
      if (!path.startsWith("/stream")) return Response.json({});
      streams += 1;
      return new Response(`${(streams === 1 ? asked : resumed).join("\n")}\n`);
    }) as typeof fetch;
    const client = httpHub({ baseUrl: "http://hub", token: async () => "tok", room: "charm", fetcher });
    expect(await collect(client.turn(WORDS, new AbortController().signal))).toEqual([
      { kind: "text", delta: "Which one?" },
      { kind: "ask", ask: { requestId: "ask-1", type: "question", prompt: "Which calendar?", options: [{ id: "w", label: "Work" }, { id: "h", label: "Home" }], cursor: 11 } },
      { kind: "done" },
    ]);
    expect(await collect(client.answer("ask-1", { optionId: "w" }, new AbortController().signal))).toEqual([{ kind: "text", delta: "Work it is." }, { kind: "done" }]);
    // Nothing else waits (the hub's list is empty), so it follows the turn on.
    expect(calls.slice(-3)).toEqual(['POST /respond {"responses":[{"requestId":"ask-1","optionId":"w"}]}', "GET /length", "GET /stream?startIndex=11"]);
  });

  it("asks the next approval when several were asked together, instead of waiting on one that settles only with the rest", async () => {
    const pending = [
      { requestId: "a1", kind: "approval", prompt: "Not known to eve: pmset -g. Approve?" },
      { requestId: "a2", kind: "approval", prompt: "Not known to eve: pmset -g custom. Approve?" },
    ];
    const calls: string[] = [];
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      const path = url.replace("http://hub/bot/v1/rooms/charm", "");
      calls.push(`${init.method ?? "GET"} ${path}`);
      if (path === "/respond") pending.splice(pending.findIndex((p) => init.body && String(init.body).includes(p.requestId)), 1);
      if (path === "/length") return Response.json({ length: 8, pending });
      return Response.json({});
    }) as typeof fetch;
    const client = httpHub({ baseUrl: "http://hub", token: async () => "tok", room: "charm", fetcher });
    const events = await collect(client.answer("a1", { optionId: "approve" }, new AbortController().signal));
    expect(events).toEqual([{ kind: "ask", ask: { requestId: "a2", type: "approval", prompt: "Not known to eve: pmset -g custom. Approve?", options: [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }] } }, { kind: "done" }]);
    expect(calls.some((call) => call.startsWith("GET /stream"))).toBe(false);
  });

  it("follows a tap answered before the news was read from the room's end, not its first line", async () => {
    const { client, calls } = hub([line("interaction.settled", { interactionId: "a1" }), line("content.completed", { kind: "text", value: "Sent." })]);
    await collect(client.answer("a1", { optionId: "approve" }, new AbortController().signal)).catch(() => []);   // where it reads from is what counts
    expect(calls.filter((c) => c.path.startsWith("/stream")).map((c) => c.path)[0]).toBe("/stream?startIndex=8");
  });

  it("names engines as people say them", () => {
    expect(engineName("custom/anthropic/claude-haiku-5.5")).toBe("Claude");
    expect(engineName("openai/gpt-5-mini")).toBe("ChatGPT");
    expect(engineName("google/gemini-3-flash")).toBe("Gemini");
    expect(engineName("custom/mistral-small")).toBe("mistral-small");
  });
});
