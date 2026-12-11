import { randomUUID } from "node:crypto";

import { batteryOf, deviceStatus, encodeServerMessage, parseDeviceMessage } from "./frames";
import { httpHub } from "./hub-client";
import { CharmSession } from "./session";
import { realTimers, type CharmMeetings } from "./types";
import { httpVoice } from "./voice-client";

/**
 * The charm's gateway (docs/plan/charm.md, C4): the same in both homes. The
 * Vercel route and the local socket server each call `prepareCharm` with
 * the board's token before upgrading, so a bad token never gets a socket,
 * then `attachCharm` with the `ws` socket they upgraded.
 */
export interface Prepared {
  readonly hubBase: string;
  readonly room: string;
  readonly token: () => Promise<string>;
  readonly headers: Readonly<Record<string, string>>;
  /** The board's own token, for moving its place in the room. */
  readonly deviceToken: string;
  /** How far the charm had heard its room; null before its first conversation. */
  readonly heard: number | null;
  /** Its first session ever: it has never read its room (a room started over is not this). */
  readonly first?: boolean;
  /** The language its firmware speaks ("en"), for speech to text; null when the board never said. */
  readonly language: string | null;
}

/** What `ws`'s WebSocket offers that the gateway uses. */
export interface WsLike {
  send(data: string | Uint8Array, options?: { binary?: boolean }): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): unknown;
  on(event: "close" | "error", listener: () => void): unknown;
}

/** Trades the board's token for a session, or null when the hub refuses it. */
export async function prepareCharm(input: {
  readonly hubBase: string;
  readonly deviceToken: string;
  /** Sent with every hub call: the protection bypass, on a protected Vercel preview. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetcher?: typeof fetch;
}): Promise<Prepared | null> {
  const fetcher = input.fetcher ?? fetch;
  const hubBase = input.hubBase.replace(/\/+$/, "");
  const headers = input.headers ?? {};
  const open = async () => {
    const response = await fetcher(`${hubBase}/bot/v1/charm/session`, { method: "POST", headers: { ...headers, authorization: `Bearer ${input.deviceToken}` } });
    if (!response.ok) return null;
    return (await response.json()) as { room: string; token: string; expiresIn: number; heard?: number | null; language?: string | null; first?: boolean };
  };
  const first = await open();
  if (first === null) return null;
  let current = { token: first.token, until: Date.now() + (first.expiresIn - 60) * 1000 };
  const token = async () => {
    if (Date.now() < current.until) return current.token;
    const next = await open();
    if (next === null) throw new Error("The hub no longer accepts this charm.");
    current = { token: next.token, until: Date.now() + (next.expiresIn - 60) * 1000 };
    return current.token;
  };
  return { hubBase, room: first.room, token, headers, deviceToken: input.deviceToken, heard: typeof first.heard === "number" ? first.heard : null, first: first.first === true, language: typeof first.language === "string" ? first.language : null };
}

/** Where the home ends sockets (Vercel: `maxDuration`), and how it keeps work alive after one closes (`waitUntil`). */
export interface AttachOptions {
  readonly socketMs?: number;
  readonly keep?: (work: Promise<unknown>) => void;
}

/** Runs one charm conversation on an upgraded socket. */
export function attachCharm(ws: WsLike, prepared: Prepared, fetcher: typeof fetch = fetch, options: AttachOptions = {}): CharmSession {
  const withHeaders = ((url: string, init: RequestInit = {}) => fetcher(url, { ...init, headers: { ...prepared.headers, ...Object.fromEntries(new Headers(init.headers)) } })) as typeof fetch;
  const voice = httpVoice({ baseUrl: prepared.hubBase, token: prepared.token, language: prepared.language, fetcher: withHeaders });
  const hub = httpHub({ baseUrl: prepared.hubBase, token: prepared.token, room: prepared.room, fetcher: withHeaders });
  const socket = {
    sendText: (text: string) => ws.send(text),
    sendBinary: (data: Uint8Array) => ws.send(data, { binary: true }),
    close: (code: number, reason: string) => ws.close(code, reason),
  };
  const sessionId = randomUUID();
  const report = (error: unknown) => console.error(`[charm] ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
  const heard = (cursor: number) =>
    void withHeaders(`${prepared.hubBase}/bot/v1/charm/heard`, {
      method: "POST",
      headers: { authorization: `Bearer ${prepared.deviceToken}`, "content-type": "application/json" },
      body: JSON.stringify({ cursor }),
    }).catch(report);
  const battery = (level: number, charging: boolean) =>
    void withHeaders(`${prepared.hubBase}/bot/v1/charm/battery`, {
      method: "POST",
      headers: { authorization: `Bearer ${prepared.deviceToken}`, "content-type": "application/json" },
      body: JSON.stringify({ level, charging }),
    }).catch(report);
  // A meeting's parts, one per socket, kept on the hub with the board's own token.
  const notesUrl = `${prepared.hubBase}/bot/v1/charm/notes`;
  const asBoard = { authorization: `Bearer ${prepared.deviceToken}`, "content-type": "application/json" };
  const meetings: CharmMeetings = {
    async save(meeting, part) {
      const response = await withHeaders(notesUrl, { method: "POST", headers: asBoard, body: JSON.stringify({ meeting, ...part }) });
      if (!response.ok) throw new Error(`The hub answered ${response.status} to saving a meeting part.`);
    },
    async parts(meeting) {
      const response = await withHeaders(`${notesUrl}?meeting=${encodeURIComponent(meeting)}`, { headers: asBoard });
      if (!response.ok) throw new Error(`The hub answered ${response.status} to a meeting's parts.`);
      return ((await response.json()) as { parts: { n: number; seconds: number; transcript: string }[] }).parts;
    },
  };
  // Approvals still open in the room, as the hub records them, read again before each new request.
  const waiting = async () => (await hub.waiting?.(AbortSignal.timeout(6_000))) ?? [];
  const session = new CharmSession(socket, voice, hub, realTimers, sessionId, report, () => heard(Math.min(hub.position(), session.openAskCursor() ?? Number.MAX_SAFE_INTEGER)), waiting, (line) =>
    console.log(`[charm] ${sessionId}: ${line}`),
    { meetings, ...(options.socketMs !== undefined ? { socketMs: options.socketMs } : {}), ...(options.keep !== undefined ? { keep: options.keep } : {}) },
  );
  // What HQ said in the charm's room while it was away (a long job's result) arrives as one alert.
  const news = async () => {
    const turns = session.turns;
    const { said, end } = await hub.news(prepared.heard ?? Number.MAX_SAFE_INTEGER, AbortSignal.timeout(10_000));
    const open = await waiting().catch(() => []);
    const last = said.at(-1);
    const clip = (text: string) => (text.length > 160 ? `${text.slice(0, 157)}…` : text);
    // An approval that opened while it was away outranks news: it is offered, for a word or a tap to answer.
    // A press or a tap got in first (or is listening now): that turn reads the room for itself, and what was read here may be settled since.
    if (session.turns !== turns || session.state !== "idle") return;
    const gone = hub.expired?.() ?? [];
    if (open.length > 0) session.offer(open.at(-1)!);
    else if (gone.length > 0) session.notify({ type: "alert", status: "Cancelled", message: gone.length === 1 ? "An old Mac request waited too long, so I didn't do it." : `${gone.length} old Mac requests waited too long, so I didn't do them.`, emotion: "sad" });
    else if (last !== undefined) session.notify({ type: "alert", status: "While you were away", message: clip(last), emotion: "happy" });
    // Its very first session (it has never read its room): a hello, so the owner knows set-up worked.
    else if (prepared.first === true) session.notify({ type: "alert", status: "Hello", message: "I'm ready. Press my button and ask me anything.", emotion: "happy" });
    heard(Math.min(end, session.openAskCursor() ?? Number.MAX_SAFE_INTEGER));   // never past an ask still open
  };
  ws.on("message", (data, isBinary) => {
    const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
    if (isBinary) return session.onBinary(new Uint8Array(bytes));
    const text = bytes.toString("utf8");
    const first = session.state === "hello";
    const message = parseDeviceMessage(text);
    // Its answer to how it is: the battery goes to the hub, for the Mac app's charm card.
    const level = message?.type === "mcp" ? batteryOf(message.payload) : null;
    if (level !== null) return battery(level.level, level.charging);
    session.onText(text);
    if (first && session.state === "idle") {
      if (message?.type === "hello" && message.mcp) socket.sendText(encodeServerMessage(deviceStatus(), sessionId));
      news().catch(report);
    }
  });
  ws.on("close", () => session.onClose());
  ws.on("error", () => session.onClose());
  return session;
}
