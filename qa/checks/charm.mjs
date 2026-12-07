import { readFileSync } from "node:fs";

import WebSocket from "ws";

import { expect } from "../harness.mjs";

/**
 * The charm end to end (docs/plan/charm.md, C4.3): a stand-in board pairs
 * through the boot check and Settings → Devices, opens its socket, holds the
 * button while it sends a recorded question as raw 60 ms Opus packets, and
 * must hear the words back, a reply on screen, and paced audio. It needs
 * voice on and costs a model turn, so it runs with QA_JOBS=1.
 */
/** "What is the capital of Japan? Answer in one short sentence." (macOS say, then ffmpeg libopus 16 kHz, 60 ms). */
const FIXTURE = new URL("../../tests/fixtures/charm/capital-16k-60ms.ogg", import.meta.url);

/** The audio packets of a one-stream Ogg Opus file. */
function packetsOf(bytes) {
  const packets = [];
  let pending = [];
  for (let at = 0; at < bytes.length; ) {
    const segments = bytes[at + 26];
    let body = at + 27 + segments;
    for (const size of bytes.subarray(at + 27, at + 27 + segments)) {
      pending.push(bytes.subarray(body, body + size));
      body += size;
      if (size < 255) {
        packets.push(Buffer.concat(pending));
        pending = [];
      }
    }
    at = body;
  }
  return packets.slice(2);
}

const base = (url) => url.replace(/\/+$/, "");
const board = { "Device-Id": "02:00:00:00:00:51", "Client-Id": "qa-charm-stand-in-01", "content-type": "application/json" };

export default [
  {
    name: "charm: a paired board asks out loud and hears the answer",
    run: async ({ call, url, withJobs }) => {
      if (!withJobs) return { skipped: "needs QA_JOBS=1" };
      if ((await call("/bot/v1/voice")).body?.on !== true) return { skipped: "voice is off on this deployment" };
      const ota = async () => (await fetch(`${base(url)}/bot/v1/charm/ota`, { method: "POST", headers: board, body: "{}" })).json();
      let answer = await ota();
      if (answer.activation) {
        const claim = await call("/bot/v1/charm/devices", { method: "POST", body: { code: answer.activation.code, name: "QA charm" } });
        expect(claim.status, 201, "typing the board's code in Settings → Devices", { body: claim.body });
        answer = await ota();
      }
      expect(typeof answer.websocket?.token, "string", "the boot check hands the paired board its socket", { answer });
      // A fresh thread, so the answer is not queued behind work an earlier run left going.
      await call("/bot/v1/rooms/charm/reset", { method: "POST", body: {} });
      const packets = packetsOf(new Uint8Array(readFileSync(FIXTURE)));
      const ws = new WebSocket(answer.websocket.url, { headers: { Authorization: `Bearer ${answer.websocket.token}`, "Protocol-Version": "1", ...board } });
      const seen = { stt: null, subtitles: [], audio: [], hello: null };
      let released = 0;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no reply within 60 s; saw ${JSON.stringify({ ...seen, audio: seen.audio.length })}`)), 60_000);
        ws.on("unexpected-response", (_request, response) => reject(new Error(`the socket was refused: ${response.statusCode}`)));
        ws.on("error", reject);
        ws.on("open", () => ws.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket", audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 } })));
        ws.on("message", async (data, binary) => {
          if (binary) return void seen.audio.push(Date.now());
          const message = JSON.parse(String(data));
          if (message.type === "hello") {
            seen.hello = message;
            ws.send(JSON.stringify({ type: "listen", state: "start", mode: "manual" }));
            for (const packet of packets) {
              ws.send(packet);
              await new Promise((done) => setTimeout(done, 60));
            }
            ws.send(JSON.stringify({ type: "listen", state: "stop" }));
            released = Date.now();
          } else if (message.type === "stt") seen.stt = message.text;
          else if (message.type === "tts" && message.state === "sentence_start") seen.subtitles.push(message.text);
          else if (message.type === "tts" && message.state === "stop") {
            clearTimeout(timer);
            ws.close();
            resolve();
          }
        });
      });
      expect(seen.hello?.audio_params?.sample_rate, 24000, "the hub says it plays 24 kHz Opus");
      expect(/japan/i.test(seen.stt ?? ""), true, "the question is heard", { stt: seen.stt });
      expect(/tokyo/i.test(seen.subtitles.join(" ")), true, "the answer is right", { subtitles: seen.subtitles });
      expect(seen.subtitles.length > 0 && seen.audio.length > 10, true, "a reply is shown and spoken", { subtitles: seen.subtitles, packets: seen.audio.length });
      const gaps = seen.audio.slice(4).map((at, index) => at - seen.audio[index + 3]).sort((a, b) => a - b);
      const median = gaps[Math.floor(gaps.length / 2)] ?? 0;
      expect(median >= 10 && median <= 40, true, "audio is paced near 20 ms a packet", { median });
      return `heard "${seen.stt}", first audio ${seen.audio[0] - released} ms after release, ${seen.audio.length} packets`;
    },
  },
];
