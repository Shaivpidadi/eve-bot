import type { CharmHub, HubEvent } from "./types";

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
  return {
    async *turn(words, signal): AsyncGenerator<HubEvent> {
      const { length } = (await (await call("/length", { signal })).json()) as { length: number };
      await call("/messages", { method: "POST", body: JSON.stringify({ message: words }), signal });
      // Ours starts when our words are consumed; anything before that belongs to an earlier turn.
      let ours = false;
      let from = length;
      const kinds = new Map<string, string>();
      // A stream can end before the turn does (the room moved to a new session): pick up from the last line seen.
      for (let attempt = 0; attempt < 4 && !signal.aborted; attempt += 1) {
        const stream = await open(from, signal);
        for await (const event of lines(stream)) {
          if (typeof event.cursor === "number") from = Math.max(from, event.cursor);
          const data = event.data ?? {};
          if (event.type === "delivery.consumed") {
            const parts = Array.isArray(data.parts) ? (data.parts as { text?: unknown }[]) : [];
            if (parts.some((part) => typeof part.text === "string" && part.text.trim() === words.trim())) ours = true;
          } else if (!ours) {
            continue;
          } else if (event.type === "model.started" && typeof data.modelId === "string") {
            yield { kind: "engine", name: engineName(data.modelId) };
          } else if (event.type === "content.delta") {
            const part = String(data.partId ?? "");
            if (typeof data.kind === "string") kinds.set(part, data.kind);
            if ((kinds.get(part) ?? "text") === "text" && typeof data.delta === "string") yield { kind: "text", delta: data.delta };
          } else if (event.type === "turn.settled" || event.type === "turn.paused" || event.type === "session.ended") {
            if (data.outcome === "failed") throw new Error("The turn failed.");
            yield { kind: "done" };
            return;
          }
        }
      }
      if (!signal.aborted) throw new Error(ours ? "The hub's stream ended before the reply did." : "The hub's stream never showed this turn.");
    },

  };
}
