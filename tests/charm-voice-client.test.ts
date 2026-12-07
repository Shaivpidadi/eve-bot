import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { httpVoice } from "../agent/lib/charm/voice-client";

/** The charm's voice through eve's voice routes (plan C3.1). */
const SPEECH = new Uint8Array(readFileSync(join(__dirname, "fixtures", "charm", "speech-48k-20ms.ogg")));

function voice(answer: (path: string) => Response, language: string | null = "en") {
  const calls: { path: string; type: string | null; auth: string | null; body: unknown }[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const path = url.replace("http://hub/bot/v1/voice", "");
    const headers = new Headers(init.headers);
    calls.push({ path, type: headers.get("content-type"), auth: headers.get("authorization"), body: init.body });
    return answer(path);
  }) as typeof fetch;
  return { client: httpVoice({ baseUrl: "http://hub/", token: async () => "tok", language, fetcher }), calls };
}

describe("httpVoice", () => {
  it("sends a press as Ogg Opus and returns the words", async () => {
    const { client, calls } = voice(() => Response.json({ text: "What's next" }));
    expect(await client.transcribe(new Uint8Array([1, 2]))).toEqual({ text: "What's next" });
    expect(calls[0]).toMatchObject({ path: "/transcribe?language=en", type: "audio/ogg", auth: "Bearer tok" });
    // A board that never said its language: speech to text detects it.
    const unsaid = voice(() => Response.json({ text: "Hola" }), null);
    await unsaid.client.transcribe(new Uint8Array([1]));
    expect(unsaid.calls[0]!.path).toBe("/transcribe");
  });

  it("asks for Opus and returns the device's raw packets", async () => {
    const { client, calls } = voice(() => new Response(SPEECH, { headers: { "content-type": "audio/ogg" } }));
    const packets = await client.speak("You have two meetings.", new AbortController().signal);
    expect(packets.length).toBe(133);
    expect(JSON.parse(String(calls[0]!.body))).toEqual({ text: "You have two meetings.", format: "opus" });
  });

  it("passes on what eve says went wrong", async () => {
    const { client } = voice(() => Response.json({ error: "Voice is off. Turn it on in Settings, Voice." }, { status: 400 }));
    await expect(client.transcribe(new Uint8Array([1]))).rejects.toThrow("Voice is off");
    await expect(client.speak("Hi", new AbortController().signal)).rejects.toThrow("Voice is off");
  });
});
