/**
 * What a charm session is built from (docs/plan/charm.md, C1.4). The socket,
 * speech and the hub are passed in, so the same core runs behind the Vercel
 * route, the local server, and under test.
 */
export interface CharmSocket {
  sendText(text: string): void;
  sendBinary(data: Uint8Array): void;
  close(code: number, reason: string): void;
}

export interface CharmVoice {
  /** Ogg Opus in, the words out. */
  transcribe(ogg: Uint8Array): Promise<string>;
  /** Words in, Opus packets of `SERVER_AUDIO.frame_duration` out. */
  speak(text: string, signal: AbortSignal): Promise<Uint8Array[]>;
}

export type HubEvent = { readonly kind: "text"; readonly delta: string } | { readonly kind: "engine"; readonly name: string } | { readonly kind: "done" };

export interface CharmHub {
  /** Runs one turn and yields its reply as it streams; stops following when `signal` aborts. */
  turn(words: string, signal: AbortSignal): AsyncIterable<HubEvent>;
}

export interface CharmTimers {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Real timers. */
export const realTimers: CharmTimers = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      const id = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => (clearTimeout(id), reject(new Error("aborted"))), { once: true });
    }),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export const LIMITS = {
  helloMs: 10_000,
  idleMs: 45_000,
  /** A turn still going at this point is left to finish on its own, under Vercel Hobby's 300 s cap. */
  handOffMs: 240_000,
  /** Packets sent at once before pacing starts. */
  prebuffer: 3,
  /** About a minute of 60 ms packets; a longer press is cut there. */
  maxPackets: 1_000,
} as const;
