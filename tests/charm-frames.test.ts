import { describe, expect, it } from "vitest";

import { DEVICE_AUDIO, emotion, encodeServerMessage, parseDeviceMessage, serverHello } from "../agent/lib/charm/frames";

/** The charm's protocol v1 frames (plan C1.1), using the examples in xiaozhi's docs/websocket.md. */
describe("device messages", () => {
  it("reads the device hello, with its audio and MCP feature", () => {
    const hello = JSON.stringify({
      type: "hello",
      version: 1,
      features: { mcp: true, aec: true },
      transport: "websocket",
      audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 },
    });
    expect(parseDeviceMessage(hello)).toEqual({ type: "hello", version: 1, audio: DEVICE_AUDIO, mcp: true });
    expect(parseDeviceMessage(JSON.stringify({ type: "hello" }))).toEqual({ type: "hello", version: 1, audio: DEVICE_AUDIO, mcp: false });
    expect(parseDeviceMessage(JSON.stringify({ type: "hello", transport: "udp" }))).toBeNull();
  });

  it("reads listen start, stop and detect, with mode and wake words", () => {
    expect(parseDeviceMessage('{"session_id":"s","type":"listen","state":"start","mode":"manual"}')).toEqual({ type: "listen", state: "start", mode: "manual", text: null });
    expect(parseDeviceMessage('{"type":"listen","state":"stop"}')).toEqual({ type: "listen", state: "stop", mode: null, text: null });
    expect(parseDeviceMessage('{"type":"listen","state":"detect","text":"Hi XiaoZhi"}')).toMatchObject({ state: "detect", text: "Hi XiaoZhi" });
    expect(parseDeviceMessage('{"type":"listen","state":"pause"}')).toBeNull();
  });

  it("reads abort and MCP answers", () => {
    expect(parseDeviceMessage('{"type":"abort","reason":"wake_word_detected"}')).toEqual({ type: "abort", reason: "wake_word_detected" });
    expect(parseDeviceMessage('{"type":"abort"}')).toEqual({ type: "abort", reason: null });
    expect(parseDeviceMessage('{"type":"mcp","payload":{"jsonrpc":"2.0","id":1,"result":{}}}')).toMatchObject({ type: "mcp", payload: { id: 1 } });
  });

  it("reads a board's resumed meeting, and takes anything odd as a new one", () => {
    expect(parseDeviceMessage('{"type":"notes","state":"start","meeting":"m-0123456789ab","part":2}')).toEqual({ type: "notes", state: "start", resume: { meeting: "m-0123456789ab", part: 2 } });
    for (const odd of ['"meeting":"../x","part":2', '"meeting":"m-0123456789ab","part":1', '"meeting":"m-0123456789ab","part":2.5', '"meeting":"m-0123456789ab"']) {
      expect(parseDeviceMessage(`{"type":"notes","state":"start",${odd}}`)).toEqual({ type: "notes", state: "start" });
    }
    expect(parseDeviceMessage('{"type":"notes","state":"stop","meeting":"m-0123456789ab","part":2}')).toEqual({ type: "notes", state: "stop" });
  });

  it("ignores what it does not know, rather than failing", () => {
    for (const frame of ["not json", "[]", "null", '{"type":"iot","descriptors":[]}', '{"type":"goodbye"}', '{"state":"start"}']) {
      expect(parseDeviceMessage(frame)).toBeNull();
    }
  });
});

describe("server messages", () => {
  it("say hello with the audio we send, and carry the session id", () => {
    const hello = JSON.parse(encodeServerMessage(serverHello(), "sess_1"));
    expect(hello).toEqual({ session_id: "sess_1", type: "hello", transport: "websocket", audio_params: { format: "opus", sample_rate: 24000, channels: 1, frame_duration: 20 } });
  });

  it("build subtitles, faces and alerts the firmware shows", () => {
    expect(JSON.parse(encodeServerMessage({ type: "tts", state: "sentence_start", text: "Claude · Two meetings." }, "s"))).toMatchObject({ type: "tts", state: "sentence_start", text: "Claude · Two meetings." });
    expect(emotion("thinking")).toEqual({ type: "llm", emotion: "thinking", text: "🤔" });
    expect([emotion("loving"), emotion("sparkle"), emotion("overwhelmed")]).toMatchObject([{ emotion: "loving" }, { emotion: "sparkle" }, { emotion: "overwhelmed" }]);
    expect(JSON.parse(encodeServerMessage({ type: "alert", status: "Job done", message: "Report ready", emotion: "happy" }, "s"))).toMatchObject({ type: "alert", status: "Job done" });
  });

  it("sends the board plain marks its fonts have: dashes, quotes, an ellipsis", () => {
    const sent = JSON.parse(encodeServerMessage({ type: "caption", text: "Saved \u2014 Maya\u2019s \u201Croadmap\u201D, pages 3\u20135\u2026" }, "s"));
    expect(sent.text).toBe(`Saved - Maya's "roadmap", pages 3-5...`);
    const note = JSON.parse(encodeServerMessage({ type: "notes", state: "saved", seconds: 90, summary: "Maya\u2019s plan \u2014 ship Friday\u2026" }, "s"));
    expect(note).toMatchObject({ type: "notes", state: "saved", seconds: 90, summary: "Maya's plan - ship Friday..." });
  });
});
