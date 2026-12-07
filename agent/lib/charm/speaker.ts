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
 */
export class Speaker {
  private started = false;
  private playing: Promise<void> = Promise.resolve();

  constructor(
    private readonly socket: CharmSocket,
    private readonly voice: CharmVoice,
    private readonly timers: CharmTimers,
    private readonly send: (message: ServerMessage) => void,
  ) {}

  get speaking(): boolean {
    return this.started;
  }

  async say(sentence: string, signal: AbortSignal, subtitle = sentence): Promise<void> {
    const made = this.voice.speak(sentence, signal);
    made.catch(() => undefined);   // awaited below; this keeps a failure while the one before plays from going unhandled
    await this.playing;
    const packets = await made;
    if (signal.aborted) return;
    if (!this.started) {
      this.started = true;
      this.send({ type: "tts", state: "start" });
    }
    this.send({ type: "tts", state: "sentence_start", text: subtitle });
    this.playing = this.play(packets, signal);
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
    if (!this.started) return;
    this.started = false;
    this.send({ type: "tts", state: "stop" });
  }
}
