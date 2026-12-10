import { followThroughMessage } from "../rooms";
import type { CharmAsk, CharmHub, HubEvent } from "./types";

/**
 * The charm's way into the hub (docs/plan/charm.md, C1.5): eve's own console
 * API over HTTP, the same on Vercel and locally. eve runs as its own function
 * or process, and the gateway never opens the store. A turn reads the room's
 * length, sends the words, then follows the stream from that point until its
 * own turn settles.
 */
export interface HubClientOptions {
  /** Where `/bot/v1` lives, e.g. `http://127.0.0.1:4274` locally. */
  readonly baseUrl: string;
  /** A short-lived API token for the device's workspace. */
  readonly token: () => Promise<string>;
  readonly room: string;
  readonly fetcher?: typeof fetch;
}

/** A model id as a person would say it: "custom/anthropic/claude-haiku-5.5" is "Claude". */
export function engineName(modelId: string): string {
  const id = modelId.toLowerCase();
  for (const [needle, name] of [["claude", "Claude"], ["gpt", "ChatGPT"], ["codex", "Codex"], ["gemini", "Gemini"], ["grok", "Grok"], ["qwen", "Qwen"], ["llama", "Llama"]] as const) {
    if (id.includes(needle)) return name;
  }
  return modelId.split("/").pop() ?? modelId;
}

type Line = { type?: string; cursor?: number; data?: Record<string, unknown> };

/** An `interaction.opened` fact as the charm needs it, or null when it is not one. */
function askOf(data: Record<string, unknown>, cursor?: number): CharmAsk | null {
  const request = (data.request ?? {}) as { kind?: unknown; prompt?: unknown; title?: unknown; options?: unknown };
  if (typeof data.interactionId !== "string" || typeof request.prompt !== "string") return null;
  const options = Array.isArray(request.options) ? (request.options as { id?: unknown; label?: unknown }[]) : [];
  return {
    requestId: data.interactionId,
    type: typeof request.kind === "string" ? request.kind : "question",
    prompt: request.prompt,
    ...(typeof request.title === "string" ? { title: request.title } : {}),
    options: options.flatMap((option) => (typeof option.id === "string" && typeof option.label === "string" ? [{ id: option.id, label: option.label }] : [])),
    ...(typeof cursor === "number" ? { cursor } : {}),
  };
}

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<Line> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let cut = buffer.indexOf("\n");
    while (cut !== -1) {
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      if (line !== "") {
        try {
          yield JSON.parse(line) as Line;
        } catch {
          // A line that is not JSON is skipped, as the console does.
        }
      }
      cut = buffer.indexOf("\n");
    }
  }
}

export function httpHub(options: HubClientOptions): CharmHub {
  const fetcher = options.fetcher ?? fetch;
  const room = `${options.baseUrl.replace(/\/+$/, "")}/bot/v1/rooms/${encodeURIComponent(options.room)}`;
  const call = async (path: string, init: RequestInit = {}) => {
    const response = await fetcher(`${room}${path}`, { ...init, headers: { authorization: `Bearer ${await options.token()}`, "content-type": "application/json" } });
    if (!response.ok) throw new Error(`The hub answered ${response.status} to ${path}.`);
    return response;
  };
  /** The room's stream from `from`. A room's first message has no session to follow for a moment: 204 until it does. */
  const open = async (from: number, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> => {
    for (let tries = 0; tries < 20 && !signal.aborted; tries += 1) {
      const stream = await call(`/stream?startIndex=${from}`, { signal });
      if (stream.status !== 204 && stream.body !== null) return stream.body;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("The hub sent no stream.");
  };
  // Where this conversation's reading got to, so an answer picks the turn up where it paused.
  let cursor = 0;
  /** Follows the stream from `from` until the turn settles or pauses; `ours` says when the reading is about our turn. */
  async function* follow(from: number, ours: (event: Line) => boolean, signal: AbortSignal, queued = false): AsyncGenerator<HubEvent> {
    let mine = false;
    const kinds = new Map<string, string>();
    // A stream can end before the turn does (the room moved to a new session): pick up from the last line seen.
    for (let attempt = 0; attempt < 4 && !signal.aborted; attempt += 1) {
      for await (const event of lines(await open(from, signal))) {
        if (typeof event.cursor === "number") from = cursor = Math.max(from, event.cursor);
        const data = event.data ?? {};
        if (!mine) {
          mine = ours(event);
          // Our words wait behind a turn that now waits on a person: they start only once it is answered, so it is asked now.
          const ask = queued && !mine && event.type === "interaction.opened" ? askOf(data, event.cursor) : null;
          if (ask !== null) {
            yield { kind: "ask", ask };
            yield { kind: "done" };
            return;
          }
          continue;
        }
        if (event.type === "call.started") {
          yield { kind: "call" };
        } else if (event.type === "call.input" && typeof data.name === "string") {
          yield { kind: "call", name: data.name };   // a tool's first line names it: what the charm shows it doing
        } else if (event.type === "model.started" && typeof data.modelId === "string") {
          yield { kind: "engine", name: engineName(data.modelId) };
        } else if (event.type === "content.delta") {
          const part = String(data.partId ?? "");
          if (typeof data.kind === "string") kinds.set(part, data.kind);
          if ((kinds.get(part) ?? "text") === "text" && typeof data.delta === "string") yield { kind: "text", delta: data.delta };
        } else if (event.type === "interaction.opened") {
          const ask = askOf(data, event.cursor);
          if (ask !== null) yield { kind: "ask", ask };
        } else if (event.type === "turn.settled" || event.type === "turn.paused" || event.type === "session.ended") {
          if (data.outcome === "failed") throw new Error("The turn failed.");
          yield { kind: "done" };
          return;
        }
      }
    }
    if (!signal.aborted) throw new Error(mine ? "The hub's stream ended before the reply did." : "The hub's stream never showed this turn.");
  }
  const expired: string[] = [];
  /** What still waits on a person in the room, as the hub records it. */
  async function waiting(signal: AbortSignal): Promise<CharmAsk[]> {
    const body = (await (await call("/length", { signal })).json()) as { pending?: { requestId?: unknown; kind?: unknown; prompt?: unknown; options?: unknown }[]; expired?: unknown };
    if (Array.isArray(body.expired)) expired.push(...body.expired.filter((prompt): prompt is string => typeof prompt === "string"));
    // A question's own choices when the hub kept them (a job's sign-off: Approve, Send back); an approval's are Approve and Deny.
    const choices = (p: { kind?: unknown; options?: unknown }) => {
      const kept = Array.isArray(p.options) ? p.options.filter((o): o is { id: string; label: string } => typeof o?.id === "string" && typeof o?.label === "string") : [];
      return kept.length > 0 ? kept : p.kind === "approval" ? [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }] : [];
    };
    return (body.pending ?? []).flatMap((p) =>
      typeof p.requestId === "string" && typeof p.prompt === "string" ? [{ requestId: p.requestId, type: String(p.kind ?? "question"), prompt: p.prompt, options: choices(p) }] : [],
    );
  }

  return {
    async *turn(words, signal): AsyncGenerator<HubEvent> {
      const { length } = (await (await call("/length", { signal })).json()) as { length: number };
      await call("/messages", { method: "POST", body: JSON.stringify({ message: words }), signal });
      // Ours starts when our words are consumed; anything before that belongs to an earlier turn.
      const consumed = (event: Line) => {
        const parts = event.type === "delivery.consumed" && Array.isArray(event.data?.parts) ? (event.data.parts as { text?: unknown }[]) : [];
        return parts.some((part) => typeof part.text === "string" && part.text.trim() === words.trim());
      };
      yield* follow(length, consumed, signal, true);
    },
    async news(from, signal) {
      const { length } = (await (await call("/length", { signal })).json()) as { length: number };
      cursor = Math.max(cursor, length);
      if (length <= from) return { said: [], end: length, waiting: [] };
      const said: string[] = [];
      // Approvals opened while the charm was away, and not settled since: a Bot's change on the Mac, an email.
      const waiting = new Map<string, CharmAsk>();
      // Read what is already recorded; stop at the end, or after a few seconds whatever happens.
      const enough = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
      try {
        for await (const event of lines(await open(from, enough))) {
          if (event.type === "content.completed" && event.data?.kind === "text" && typeof event.data.value === "string") said.push(event.data.value.trim());
          const ask = event.type === "interaction.opened" ? askOf(event.data ?? {}, event.cursor) : null;
          if (ask !== null) waiting.set(ask.requestId, ask);
          if (event.type === "interaction.settled" && typeof event.data?.interactionId === "string") waiting.delete(event.data.interactionId);
          if (typeof event.cursor === "number" && event.cursor >= length) break;
        }
      } catch {
        // Partial news is still news.
      }
      return { said: said.filter((text) => text !== ""), end: length, waiting: [...waiting.values()] };
    },
    position: () => cursor,
    async followThrough(reply) {
      const base = options.baseUrl.replace(/\/+$/, "");
      const judged = await fetcher(`${base}/bot/v1/charm/promised`, {
        method: "POST",
        headers: { authorization: `Bearer ${await options.token()}`, "content-type": "application/json" },
        body: JSON.stringify({ reply }),
      });
      if (!judged.ok || ((await judged.json()) as { promised?: unknown }).promised !== true) return;
      await call("/messages", { method: "POST", body: JSON.stringify({ message: followThroughMessage(reply) }) });
    },
    waiting,
    expired: () => expired.splice(0),
    async *answer(requestId, response, signal): AsyncGenerator<HubEvent> {
      // Tapped before the news was read, it knows no place in the room yet: from the end, not the room's first line.
      const from = cursor > 0 ? cursor : ((await (await call("/length", { signal })).json()) as { length: number }).length;
      await call("/respond", { method: "POST", body: JSON.stringify({ responses: [{ requestId, ...response }] }), signal });
      // Approvals asked together settle together: while another still waits, this one does not settle,
      // and following it would hang. The next one is asked instead; the last answer follows the turn.
      const next = (await waiting(signal).catch(() => [] as CharmAsk[])).find((ask) => ask.requestId !== requestId);
      if (next !== undefined) {
        yield { kind: "ask", ask: next };
        yield { kind: "done" };
        return;
      }
      // The turn carries on once eve has the answer.
      yield* follow(from, (event) => event.type === "interaction.settled" && event.data?.interactionId === requestId, signal);
    },
  };
}
