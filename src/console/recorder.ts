"use client";

import { api, errorMessage, isRecord } from "./api";

/**
 * Push-to-talk through the server (plan V2.2): record with MediaRecorder,
 * send the clip to `/bot/v1/voice/transcribe`, get the words back. Safari
 * records `audio/mp4` and not webm, so the format is whatever the browser says
 * it supports, in this order.
 */
const PREFERRED = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"] as const;

export function recordingType(supports: (type: string) => boolean = (type) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(type)): string | null {
  return PREFERRED.find((type) => supports(type)) ?? null;
}

let voiceOn: Promise<boolean> | null = null;

/** Whether this deployment transcribes on the server (Settings, Voice), asked once per page. */
export function serverVoice(): Promise<boolean> {
  voiceOn ??= api("/bot/v1/voice")
    .then(async (response) => {
      const body: unknown = await response.json().catch(() => null);
      return response.ok && isRecord(body) && body.on === true;
    })
    .catch(() => false);
  return voiceOn;
}

export interface Recording {
  /** Stops recording and resolves with the words, or rejects with a sentence to show. */
  stop(): Promise<string>;
  cancel(): void;
}

export async function startRecording(): Promise<Recording> {
  const type = recordingType();
  if (type === null) throw new Error("This browser cannot record audio.");
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const recorder = new MediaRecorder(stream, { mimeType: type });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (event) => event.data.size > 0 && chunks.push(event.data);
  const stopped = new Promise<void>((resolve) => (recorder.onstop = () => resolve()));
  const release = () => stream.getTracks().forEach((track) => track.stop());
  recorder.start();
  return {
    async stop() {
      recorder.stop();
      await stopped;
      release();
      const clip = new Blob(chunks, { type });
      const response = await api("/bot/v1/voice/transcribe", { method: "POST", contentType: type, body: clip });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) throw new Error(isRecord(body) && typeof body.error === "string" ? body.error : await errorMessage(response, "Could not transcribe that."));
      return isRecord(body) && typeof body.text === "string" ? body.text : "";
    },
    cancel() {
      if (recorder.state !== "inactive") recorder.stop();
      release();
    },
  };
}
