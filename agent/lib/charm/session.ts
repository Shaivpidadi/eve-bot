import { darkTheme, emotion, encodeServerMessage, parseDeviceMessage, serverHello, type ServerMessage } from "./frames";
import { oggFromPackets } from "./ogg";
import { matchAnswer, planAsk } from "./asks";
import { followReply } from "./reply";
import { Endpointer, opusMeter } from "./vad";
import { Speaker } from "./speaker";
import { LIMITS, type CharmAsk, type CharmHub, type CharmSocket, type CharmTimers, type CharmVoice } from "./types";

export const APOLOGY = "Sorry, something went wrong. Try again?";
/** Said instead of starting a request while the room waits on an approval. */
export const WAITING_LINE = "Something is waiting for your OK in the console first. Ask me again once it's done.";

export type SessionState = "hello" | "idle" | "listening" | "thinking" | "speaking" | "closed";

/**
 * One charm conversation over one socket (docs/plan/charm.md, C1.4):
 * hello → idle → listening → thinking → speaking → idle, with an abort from
 * anywhere. Closes when no hello comes within 10 s, and after 45 s idle,
 * which keeps under Vercel's cap and lets the device sleep.
 */
export class CharmSession {
  state: SessionState = "hello";
  private packets: Uint8Array[] = [];
  private timer: unknown = null;
  private turn: AbortController | null = null;
  /** A question the next press answers (see ./asks). */
  private pending: CharmAsk | null = null;
  /** Set in the firmware's auto and realtime modes, where the server decides when the person is done. */
  private endpointer: Endpointer | null = null;
  /** A turn just ended, so the next listen is the follow-up window. */
  private replied = false;
  /** Loudness for a board whose packets carry no voice flag (./vad), loaded at hello. */
  private meter: { level(packet: Uint8Array): number; close(): void } | null = null;
  private readonly speaker: Speaker;

  constructor(
    private readonly socket: CharmSocket,
    private readonly voice: CharmVoice,
    private readonly hub: CharmHub,
    private readonly timers: CharmTimers,
    private readonly sessionId: string,
    /** Where a failed turn is reported; the person only hears an apology. */
    private readonly report: (error: unknown) => void = () => undefined,
    /** Called when a turn is over and the charm has heard it (the gateway moves its place in the room). */
    private readonly afterTurn: () => void = () => undefined,
    /** What still waits for a person's approval in the room: a new request would only queue behind it. */
    private readonly waiting: () => Promise<readonly string[]> = async () => [],
  ) {
    this.speaker = new Speaker(socket, voice, timers, (message) => this.send(message));
    this.arm(LIMITS.helloMs, "no hello");
  }

  onText(frame: string): void {
    const message = parseDeviceMessage(frame);
    if (message === null || this.state === "closed") return;
    if (message.type === "hello") {
      this.send(serverHello());
      // Always dark: black is off on the AMOLED, so the screen's rounded edges disappear into the case.
      if (message.mcp) this.send(darkTheme());
      this.toIdle();
      if (this.meter === null) void this.loadMeter();
    } else if (this.state === "hello") {
      return;
    } else if (message.type === "abort") {
      this.abort();
    } else if (message.type === "listen" && message.state === "start") {
      this.abort();
      this.state = "listening";
      this.packets = [];
      // After a reply the device listens for a follow-up; when none comes, it sleeps sooner than after a tap.
      const wait = this.replied ? 5_000 : 8_000;
      this.replied = false;
      this.endpointer = message.mode === "auto" || message.mode === "realtime" ? new Endpointer(60, 840, wait, (packet) => this.meter?.level(packet) ?? -Infinity) : null;
      this.disarm();
    } else if (message.type === "listen" && message.state === "stop" && this.state === "listening") {
      void this.answer(this.packets);
    }
  }

  onBinary(data: Uint8Array): void {
    if (this.state !== "listening") return;
    if (this.packets.length < LIMITS.maxPackets) this.packets.push(data);
    const heard = this.endpointer?.push(data) ?? null;
    if (heard === "speech-ended") void this.answer(this.packets);
    else if (heard === "no-speech") {
      // Nothing said after a tap or a reply: the conversation is over, and the device can sleep.
      this.onClose();
      this.socket.close(1000, "no speech");
    }
  }

  /** The socket went away: stop everything. A turn already sent goes on in eve. */
  onClose(): void {
    this.meter?.close();
    this.meter = null;
    this.turn?.abort();
    this.turn = null;
    this.disarm();
    this.state = "closed";
  }

  private async loadMeter(): Promise<void> {
    const meter = await opusMeter();
    if (meter === null) return;
    if (this.state === "closed" || this.meter !== null) meter.close();
    else this.meter = meter;
  }

  private async answer(packets: readonly Uint8Array[]): Promise<void> {
    this.state = "thinking";
    this.endpointer = null;
    const turn = new AbortController();
    this.turn = turn;
    const say = (sentence: string, subtitle: string) => {
      this.state = "speaking";
      return this.speaker.say(sentence, turn.signal, subtitle);
    };
    try {
      const words = packets.length === 0 ? "" : (await this.voice.transcribe(oggFromPackets(packets, { frameMs: 60 }))).trim();
      if (turn.signal.aborted || words === "") return;
      this.send({ type: "stt", text: words });
      this.send(emotion("thinking"));
      const asked = this.pending;
      let events = (signal: AbortSignal) => this.hub.turn(words, signal);
      if (asked === null) {
        // The room is paused on an approval: a new request would wait behind it, the charm thinking for minutes.
        const open = await this.waiting().catch(() => [] as readonly string[]);
        if (open.length > 0 && !turn.signal.aborted) {
          const what = open.at(-1)!;
          this.send({ type: "alert", status: "Waiting for you", message: what.length > 160 ? `${what.slice(0, 157)}…` : what, emotion: "thinking" });
          return await say(WAITING_LINE, WAITING_LINE);
        }
      }
      if (asked !== null) {
        const answer = matchAnswer(words, asked);
        if (answer === null) return await say(planAsk(asked).line, planAsk(asked).line);
        this.pending = null;
        if (answer === "cancel") return await say("Okay, I left it.", "Okay, I left it.");
        events = (signal) => this.hub.answer(asked.requestId, answer, signal);
      }
      const reply = await followReply({ events, signal: turn.signal, timers: this.timers, say });
      if (reply.ask !== null && !turn.signal.aborted) {
        const plan = planAsk(reply.ask);
        if (plan.alert !== undefined) this.send(plan.alert);
        this.pending = plan.byVoice ? reply.ask : null;
        await say(plan.line, plan.line);
      }
    } catch (error) {
      this.report(error);
      if (!turn.signal.aborted) {
        await say(APOLOGY, APOLOGY).catch((again: unknown) => {
          // Speech itself failed: the apology goes on screen, and the stop below ends the turn on the device.
          this.report(again);
          this.speaker.show(APOLOGY);
        });
      }
    } finally {
      if (this.turn === turn) {
        this.turn = null;
        this.speaker.stop();
        this.replied = true;
        this.toIdle();
        this.afterTurn();
      }
    }
  }

  /** Shows something on the device: an alert with news from while it was away. */
  notify(message: ServerMessage): void {
    this.send(message);
  }

  private abort(): void {
    const turn = this.turn;
    if (turn === null) return;
    this.turn = null;
    turn.abort();
    this.speaker.stop();
    this.toIdle();
  }

  private toIdle(): void {
    if (this.state === "closed") return;
    this.state = "idle";
    this.arm(LIMITS.idleMs, "idle");
  }

  private arm(ms: number, reason: string): void {
    this.disarm();
    this.timer = this.timers.setTimeout(() => {
      this.onClose();
      this.socket.close(1000, reason);
    }, ms);
  }

  private disarm(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  private send(message: ServerMessage): void {
    if (this.state !== "closed") this.socket.sendText(encodeServerMessage(message, this.sessionId));
  }
}
