/**
 * xiaozhi-esp32's WebSocket protocol, version 1 (docs/plan/charm.md, C1.1):
 * JSON in text frames, raw Opus packets in binary frames. Only what the
 * device sends is parsed; anything else is ignored, never fatal, because
 * firmware adds message types over time.
 */

export interface AudioParams {
  readonly format: "opus";
  readonly sample_rate: number;
  readonly channels: number;
  readonly frame_duration: number;
}

export type ListenMode = "auto" | "manual" | "realtime";

/** What the device sends. */
export type DeviceMessage =
  | { readonly type: "hello"; readonly version: number; readonly audio: AudioParams; readonly mcp: boolean }
  | { readonly type: "listen"; readonly state: "start" | "stop" | "detect"; readonly mode: ListenMode | null; readonly text: string | null }
  | { readonly type: "abort"; readonly reason: string | null }
  | { readonly type: "mcp"; readonly payload: unknown }
  /** Notes mode on this repo's firmware: the listen that follows (or the one under way) is a meeting, until stop. */
  /** A meeting carried on over a new connection (Vercel's sockets end at 300 s) names itself and its part. */
  | { readonly type: "notes"; readonly state: "start" | "stop"; readonly resume?: { readonly meeting: string; readonly part: number } };

/** The audio the device records: 16 kHz mono, 60 ms Opus (it says so in `hello`). */
export const DEVICE_AUDIO: AudioParams = { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 };

/**
 * What we play to it: 20 ms packets, decoded at 24 kHz. ElevenLabs only
 * speaks 48 kHz Opus, and an Opus decoder plays any packet at the rate it was
 * opened with (docs/research/charm-spikes.md, C0.2).
 */
export const SERVER_AUDIO: AudioParams = { format: "opus", sample_rate: 24000, channels: 1, frame_duration: 20 };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const positive = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback);

function audioParams(value: unknown): AudioParams {
  const raw = isRecord(value) ? value : {};
  return {
    format: "opus",
    sample_rate: positive(raw.sample_rate, DEVICE_AUDIO.sample_rate),
    channels: positive(raw.channels, DEVICE_AUDIO.channels),
    frame_duration: positive(raw.frame_duration, DEVICE_AUDIO.frame_duration),
  };
}

/** A text frame from the device, or null for anything we do not act on. */
export function parseDeviceMessage(frame: string): DeviceMessage | null {
  let raw: unknown;
  try {
    raw = JSON.parse(frame);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  switch (raw.type) {
    case "hello": {
      if (raw.transport !== undefined && raw.transport !== "websocket") return null;
      const features = isRecord(raw.features) ? raw.features : {};
      return { type: "hello", version: positive(raw.version, 1), audio: audioParams(raw.audio_params), mcp: features.mcp === true };
    }
    case "listen": {
      if (raw.state !== "start" && raw.state !== "stop" && raw.state !== "detect") return null;
      const mode = raw.mode === "auto" || raw.mode === "manual" || raw.mode === "realtime" ? raw.mode : null;
      return { type: "listen", state: raw.state, mode, text: text(raw.text) };
    }
    case "abort":
      return { type: "abort", reason: text(raw.reason) };
    case "mcp":
      return { type: "mcp", payload: raw.payload };
    case "notes":
      if (raw.state === "stop") return { type: "notes", state: "stop" };
      if (raw.state !== "start") return null;
      // A part number past 1 and a meeting id the hub gave out: anything else starts a new meeting.
      return typeof raw.meeting === "string" && /^[a-z0-9-]{8,64}$/.test(raw.meeting) && Number.isInteger(raw.part) && (raw.part as number) >= 2 && (raw.part as number) <= 64
        ? { type: "notes", state: "start", resume: { meeting: raw.meeting, part: raw.part as number } }
        : { type: "notes", state: "start" };
    default:
      return null;
  }
}

/** What we send; `session_id` is added by the session. */
export type ServerMessage =
  | { readonly type: "hello"; readonly transport: "websocket"; readonly audio_params: AudioParams }
  | { readonly type: "stt"; readonly text: string }
  | { readonly type: "tts"; readonly state: "start" | "stop" }
  | { readonly type: "tts"; readonly state: "sentence_start"; readonly text: string }
  | { readonly type: "llm"; readonly emotion: string; readonly text: string }
  | { readonly type: "alert"; readonly status: string; readonly message: string; readonly emotion: string }
  | { readonly type: "mcp"; readonly payload: unknown }
  /** A few words on what HQ is doing while it works; this repo's firmware shows them at the top for a few seconds, stock firmware ignores them. */
  | { readonly type: "caption"; readonly text: string }
  /** Notes mode: start/stop, keep-alive tick, or the meeting's outcome (saved with a short summary, empty, or failed). */
  | { readonly type: "notes"; readonly state: "start" | "stop" | "live"; readonly seconds?: number }
  | { readonly type: "notes"; readonly state: "saved" | "empty" | "failed"; readonly seconds: number; readonly summary?: string }
  /** The socket is about to end (Vercel's 300 s): the board reconnects at once and starts this meeting's next part. */
  | { readonly type: "notes"; readonly state: "continue"; readonly meeting: string; readonly part: number };

/** What the charm shows HQ doing, by the tool it called; null says nothing (a tool too quick or too dull to mention). */
export function captionFor(name: string): string | null {
  const tool = name.split("__").pop() ?? name;   // a connector's tools come as "<connector>__<tool>"
  // Short: the charm's status bar fits about 16 characters between its icons.
  if (tool.startsWith("mac_")) return tool === "mac_look" || tool === "mac_see" ? "Looking at Mac..." : "Using your Mac...";
  if (tool === "browse" || tool.startsWith("browser_") || tool.startsWith("page_")) return "Browsing...";
  const captions: Record<string, string> = {
    assign_job: "Starting a job...", run_job: "Starting a job...", hire_bot: "Hiring a bot...",
    list_jobs: "Checking jobs...", job_status: "Checking jobs...", cancel_job: "Stopping a job...",
    web_search: "Searching...", message_teammate: "Asking a bot...",
    read_file: "Reading a file...", write_file: "Writing a file...", bash: "Running...",
  };
  return captions[tool] ?? null;
}

/** The `llm` face for a mood: the firmware matches the name (`emotion`). */
export const EMOTIONS = {
  neutral: "😶",
  happy: "🙂",
  thinking: "🤔",
  sad: "😔",
  surprised: "😲",
  loving: "😍",
  sparkle: "✨",
  overwhelmed: "😵‍💫",
} as const;
export type Emotion = keyof typeof EMOTIONS;

export const serverHello = (): ServerMessage => ({ type: "hello", transport: "websocket", audio_params: SERVER_AUDIO });
/** Asks a board with MCP for its dark theme (`self.screen.set_theme`), which it keeps across restarts. */
export const darkTheme = (): ServerMessage => ({
  type: "mcp",
  payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "self.screen.set_theme", arguments: { theme: "dark" } } },
});
/** Asks a board with MCP how it is (`self.get_device_status`); its answer carries the battery, when it has one. */
export const STATUS_CALL_ID = 2;
export const deviceStatus = (): ServerMessage => ({
  type: "mcp",
  payload: { jsonrpc: "2.0", id: STATUS_CALL_ID, method: "tools/call", params: { name: "self.get_device_status", arguments: {} } },
});

export interface Battery {
  readonly level: number;
  readonly charging: boolean;
}

/** The battery in a board's answer to `deviceStatus`, or null for anything else (another call, no battery, odd JSON). */
export function batteryOf(payload: unknown): Battery | null {
  if (!isRecord(payload) || payload.id !== STATUS_CALL_ID || !isRecord(payload.result)) return null;
  const first = Array.isArray(payload.result.content) ? payload.result.content[0] : undefined;
  if (!isRecord(first) || typeof first.text !== "string") return null;
  let status: unknown;
  try {
    status = JSON.parse(first.text);
  } catch {
    return null;
  }
  const battery = isRecord(status) && isRecord(status.battery) ? status.battery : null;
  if (battery === null || typeof battery.level !== "number" || !Number.isFinite(battery.level)) return null;
  return { level: Math.max(0, Math.min(100, Math.round(battery.level))), charging: battery.charging === true };
}

export const emotion = (name: Emotion): ServerMessage => ({ type: "llm", emotion: name, text: EMOTIONS[name] });

/**
 * The charm's fonts are basic Latin and Latin-1: a dash, curly quote or ellipsis from HQ ("Saved — ...")
 * shows as a blank there, so what it is sent uses the plain marks that look the same.
 */
const PLAIN: Record<string, string> = { "\u2014": "-", "\u2013": "-", "\u2018": "'", "\u2019": "'", "\u201C": '"', "\u201D": '"', "\u2026": "...", "\u00A0": " ", "\u202F": " " };
const plain = (text: string): string => text.replace(/[\u2014\u2013\u2018\u2019\u201C\u201D\u2026\u00A0\u202F]/g, (mark) => PLAIN[mark] ?? mark);

export function encodeServerMessage(message: ServerMessage, sessionId: string): string {
  return JSON.stringify({ session_id: sessionId, ...message }, (_key, value: unknown) => (typeof value === "string" ? plain(value) : value));
}
