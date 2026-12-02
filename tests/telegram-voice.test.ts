import { describe, expect, it } from "vitest";

import { downloadVoice, voiceContext, voiceNoteOf } from "../agent/lib/telegram-voice";

describe("Telegram voice notes", () => {
  it("are read from the raw message eve leaves them in", () => {
    expect(voiceNoteOf({ voice: { file_id: "AwAD", duration: 7, mime_type: "audio/ogg" } })).toEqual({ fileId: "AwAD", seconds: 7, mime: "audio/ogg" });
    expect(voiceNoteOf({ text: "hi" })).toBeNull();
    expect(voiceNoteOf(null)).toBeNull();
  });

  it("are fetched with getFile, then from Telegram's file address", async () => {
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      if (url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "voice/file_1.oga" } });
      return new Response(new Uint8Array([4, 5, 6]));
    }) as unknown as typeof fetch;
    expect(await downloadVoice("123:abc", { fileId: "AwAD", seconds: 3, mime: "audio/ogg" }, fetcher)).toEqual(new Uint8Array([4, 5, 6]));
    expect(urls).toEqual(["https://api.telegram.org/bot123:abc/getFile", "https://api.telegram.org/file/bot123:abc/voice/file_1.oga"]);
  });

  it("reach HQ as context that cannot break out of its quotes", () => {
    expect(voiceContext('Say "hi" to Ava')).toBe(`The person sent a voice note instead of typing. Treat its transcript as their message: "Say 'hi' to Ava"`);
  });
});
