import { SERVER_AUDIO, type ServerMessage } from "./frames";
import { LIMITS, type CharmSocket, type CharmTimers, type CharmVoice } from "./types";

/**
 * Says sentences to the device (docs/plan/charm.md, C1.4): `tts start` once,
 * then each sentence's subtitle and its Opus packets, paced. The firmware's
 * decode queue is small, so three packets go at once and the rest one per
 * packet length, timed from the start so delays do not add up.
 */
export class Speaker {
  private started = false;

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
    const packets = await this.voice.speak(sentence, signal);
    if (signal.aborted) return;
    if (!this.started) {
      this.started = true;
      this.send({ type: "tts", state: "start" });
    }
    this.send({ type: "tts", state: "sentence_start", text: subtitle });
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
