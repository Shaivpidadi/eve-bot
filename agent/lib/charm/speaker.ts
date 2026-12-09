import { SERVER_AUDIO, type ServerMessage } from "./frames";
import { LIMITS, type CharmSocket, type CharmTimers, type CharmVoice } from "./types";

/**
 * Says sentences to the device (docs/plan/charm.md, C1.4): `tts start` once,
 * then each sentence's subtitle and its Opus packets, paced. The firmware's
 * decode queue is small, so three packets go at once and the rest one per
 * packet length, timed from the start so delays do not add up.
 *
 * A sentence's voice is made as soon as it is said, while the one before it
 * plays: `say` returns once its sentence starts playing, and `finish` waits
 * for the last to end. A local voice takes about as long to make a sentence
 * as to play it, so made one after another every sentence waited again.
 *
 * A sentence whose voice fails or takes longer than `LIMITS.voiceMs` is shown
 * as text instead, and so is the rest of that turn: the answer is never lost
 * to a stalled voice, and the person is not left waiting on it.
 */
export class Speaker {
  private started = false;
  private playing: Promise<void> = Promise.resolve();
  /** The voice failed this turn: what is left is shown, not said. */
  private voiceDown = false;

  constructor(
    private readonly socket: CharmSocket,
    private readonly voice: CharmVoice,
    private readonly timers: CharmTimers,
    private readonly send: (message: ServerMessage) => void,
    private readonly report: (error: unknown) => void = () => undefined,
  ) {}

  get speaking(): boolean {
    return this.started;
  }

  /** The voice failed this turn, so what was said went to the chat as text only. */
  get silent(): boolean {
    return this.voiceDown;
  }

  async say(sentence: string, signal: AbortSignal, subtitle = sentence): Promise<void> {
    if (this.voiceDown) {
      await this.playing;
      if (!signal.aborted) this.show(subtitle);
      return;
    }
    const made = this.voiced(sentence, signal);
    made.catch(() => undefined);   // awaited below; this keeps a failure while the one before plays from going unhandled
    await this.playing;
    let packets: readonly Uint8Array[];
    try {
      packets = await made;
    } catch (error) {
      if (signal.aborted) return;
      this.report(error);
      this.voiceDown = true;
      this.show(subtitle);
      return;
    }
    if (signal.aborted) return;
    if (!this.started) {
      this.started = true;
      this.send({ type: "tts", state: "start" });
    }
    this.send({ type: "tts", state: "sentence_start", text: subtitle });
    this.playing = this.play(packets, signal);
  }

  /** A sentence's voice, given up on after `LIMITS.voiceMs`. */
  private async voiced(sentence: string, signal: AbortSignal): Promise<readonly Uint8Array[]> {
    // Already stopped: its abort will never fire, and the voice would be made for nothing for up to the limit.
    if (signal.aborted) throw new Error("Stopped.");
    const limit = new AbortController();
    const stopLimit = () => limit.abort();
    signal.addEventListener("abort", stopLimit, { once: true });
    const timer = this.timers.setTimeout(() => limit.abort(new Error(`The voice took longer than ${LIMITS.voiceMs / 1000} s for one sentence.`)), LIMITS.voiceMs);
    try {
      return await Promise.race([
        this.voice.speak(sentence, limit.signal),
        new Promise<never>((_, reject) => limit.signal.addEventListener("abort", () => reject(limit.signal.reason ?? new Error("Stopped.")), { once: true })),
      ]);
    } finally {
      this.timers.clearTimeout(timer);
      signal.removeEventListener("abort", stopLimit);
    }
  }

  /** Waits until everything said has been sent at its pace. */
  finish(): Promise<void> {
    return this.playing;
  }

  private async play(packets: readonly Uint8Array[], signal: AbortSignal): Promise<void> {
    const start = this.timers.now();
    for (const [index, packet] of packets.entries()) {
      if (index >= LIMITS.prebuffer) {
        const wait = start + (index - LIMITS.prebuffer + 1) * SERVER_AUDIO.frame_duration - this.timers.now();
        if (wait > 0) await this.timers.sleep(wait, signal).catch(() => undefined);
      }
      if (signal.aborted) return;
      this.socket.sendBinary(packet);
    }
  }

  /** Shows a line with no audio, when speech itself failed; `stop()` then ends it, so the device goes back to idle. */
  show(subtitle: string): void {
    if (!this.started) {
      this.started = true;
      this.send({ type: "tts", state: "start" });
    }
    this.send({ type: "tts", state: "sentence_start", text: subtitle });
  }

  /** Ends speech, if any was started. */
  stop(): void {
    this.voiceDown = false;
    if (!this.started) return;
    this.started = false;
    this.send({ type: "tts", state: "stop" });
  }
}
