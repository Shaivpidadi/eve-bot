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
  /** The words, or the words with how sure the model was they were speech (see speech/index.ts, Heard). */
  transcribe(ogg: Uint8Array, signal?: AbortSignal): Promise<string | { readonly text: string; readonly noSpeech?: number; readonly logprob?: number }>;
  /** Words in, Opus packets of `SERVER_AUDIO.frame_duration` out. */
  speak(text: string, signal: AbortSignal): Promise<Uint8Array[]>;
}

/** Something the turn is waiting on (eve's `interaction.opened`): an approval, a question, a budget. */
export interface CharmAsk {
  readonly requestId: string;
  /** eve's kind: `approval`, `question`, `budget`, or another it adds. */
  readonly type: string;
  readonly prompt: string;
  readonly title?: string;
  readonly options: readonly { readonly id: string; readonly label: string }[];
  /** Where it opened in the room's stream: the charm's place there never moves past an ask still open. */
  readonly cursor?: number;
}

export type HubEvent =
  | { readonly kind: "text"; readonly delta: string }
  | { readonly kind: "engine"; readonly name: string }
  | { readonly kind: "ask"; readonly ask: CharmAsk }
  /** The turn called a tool: it did something, not only said something. */
  | { readonly kind: "call"; readonly name?: string }
  | { readonly kind: "done" };

export interface CharmHub {
  /** Runs one turn and yields its reply as it streams; stops following when `signal` aborts. */
  turn(words: string, signal: AbortSignal): AsyncIterable<HubEvent>;
  /** Answers what the last turn asked, and follows the turn as it carries on. */
  answer(requestId: string, response: { readonly optionId?: string; readonly text?: string; readonly spoken?: string }, signal: AbortSignal): AsyncIterable<HubEvent>;
  /** What was said in the room after `from`, where the room ends now (the outbox, C5.1), and what still waits for a person's approval. */
  news(from: number, signal: AbortSignal): Promise<{ readonly said: readonly string[]; readonly end: number; readonly waiting?: readonly CharmAsk[] }>;
  /** What still waits on a person in the room, as the hub records it: an approval opened while the charm was away. */
  waiting?(signal: AbortSignal): Promise<readonly CharmAsk[]>;
  /** The Mac approvals the hub denied, on the last `waiting`, for waiting too long; each is given once. */
  expired?(): readonly string[];
  /** How far this conversation has read the room. */
  position(): number;
  /**
   * A reply from a turn that called no tool: the hub asks a model whether it said an action was
   * starting now, and if so tells HQ to do it. Best effort, in the background.
   */
  followThrough?(reply: string): Promise<void>;
}

/** A meeting's parts on the hub, kept by each connection that recorded one (`/bot/v1/charm/notes`). */
export interface CharmMeetings {
  save(meeting: string, part: { readonly n: number; readonly seconds: number; readonly transcript: string }): Promise<void>;
  parts(meeting: string): Promise<readonly { readonly n: number; readonly seconds: number; readonly transcript: string }[]>;
}

/** What only some homes have: Vercel's socket ends at `socketMs`, and work after it is kept alive with `keep` (waitUntil). */
export interface CharmSessionOptions {
  readonly meetings?: CharmMeetings;
  readonly socketMs?: number;
  readonly keep?: (work: Promise<unknown>) => void;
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
      if (signal?.aborted) return reject(new Error("aborted"));   // an abort already done never fires again
      const stop = () => (clearTimeout(id), reject(new Error("aborted")));
      // Its listener goes with it: a turn sleeps once a packet, and kept, they piled up on the turn's signal.
      const id = setTimeout(() => (signal?.removeEventListener("abort", stop), resolve()), ms);
      signal?.addEventListener("abort", stop, { once: true });
    }),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export const LIMITS = {
  helloMs: 10_000,
  /** News waits this long after hello: a press connects, then asks to listen, and news sent between would chime into the mic. */
  newsAfterHelloMs: 1_500,
  idleMs: 45_000,
  /** A turn still going at this point is left to finish on its own, under Vercel Hobby's 300 s cap. */
  handOffMs: 240_000,
  /** A meeting's part is saved and the board told to carry on this long before its socket ends. */
  rolloverBeforeMs: 60_000,
  /** How long the part that ends a meeting waits for earlier parts still being saved. */
  partsWaitMs: 45_000,
  /** How often a long turn tells the board it is still thinking: the stock firmware hangs up after 120 s of nothing. */
  nudgeMs: 30_000,
  /** The longest the words heard may take to come back: a stalled speech server ends the turn, not the charm. */
  transcribeMs: 25_000,
  /** Packets (20 ms each) sent at once before pacing starts: 200 ms for Wi-Fi to stall in, half the firmware's 20-packet queue. */
  prebuffer: 10,
  /** About a minute of 60 ms packets; a longer press is cut there. */
  maxPackets: 1_000,
  /**
   * The longest one sentence's voice may take to make. A local voice makes one in well under
   * a second natively, a few seconds in Docker; a stalled one took 60 s, and the reply waited.
   */
  voiceMs: 15_000,
} as const;
