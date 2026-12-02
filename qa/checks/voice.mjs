import { readFile } from "node:fs/promises";

import { expect } from "../harness.mjs";

/**
 * Push-to-talk's transcription route (plan V4.2). Skipped when voice is off.
 * The transcription itself needs a real recording: QA_VOICE_CLIP=<file.webm>
 * (or .ogg, .m4a); without one only the refusals are checked.
 */
const TYPES = { webm: "audio/webm", ogg: "audio/ogg", m4a: "audio/mp4", mp3: "audio/mpeg", wav: "audio/wav" };

const send = (url, token, type, body) =>
  fetch(`${url.replace(/\/+$/, "")}/bot/v1/voice/transcribe`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": type }, body });

export default [
  {
    name: "voice: a recording becomes text, and anything else is refused",
    run: async ({ url, token }) => {
      const probe = await send(url, token, "text/plain", "hello");
      const said = await probe.json().catch(() => null);
      if (probe.status === 400 && /Voice is off/.test(said?.error ?? "")) return { skipped: "voice is off on this deployment" };
      expect(probe.status, 400, "a body that is not audio", { body: said });
      const clip = process.env.QA_VOICE_CLIP?.trim();
      if (!clip) return "refusals only (set QA_VOICE_CLIP for a transcription)";
      const type = TYPES[clip.split(".").at(-1)] ?? "audio/webm";
      const heard = await send(url, token, type, await readFile(clip));
      const body = await heard.json().catch(() => null);
      expect(heard.status, 200, "transcribing the clip", { body });
      expect(typeof body?.text === "string" && body.text.length > 0, true, "a transcript came back", { body });
      return `heard: ${body.text.slice(0, 60)}`;
    },
  },
];
