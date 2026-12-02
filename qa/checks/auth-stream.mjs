import { expect } from "../harness.mjs";

/**
 * A room stream opened with an API token ends when its client is disabled
 * (security finding eve-bot-2/1): rechecked every 30 s, idle or not. Needs a
 * room with a live session, so it sends one short message (QA_JOBS=1).
 */
const base = (url) => url.replace(/\/+$/, "");

export default [
  {
    name: "auth: a token's room stream ends when its client is disabled",
    run: async ({ call, url, withJobs }) => {
      if (!withJobs) return { skipped: "needs QA_JOBS=1" };
      const room = `qa-stream-${Date.now().toString(36)}`;
      const sent = await call(`/bot/v1/rooms/${room}/messages`, { method: "POST", body: { message: "Reply with the single word OK." } });
      expect(sent.status < 300, true, "starting the room", { body: sent.body });
      const made = await call("/bot/v1/auth/clients", { method: "POST", body: { name: "QA stream", scopes: ["rooms:read"] } });
      expect(made.status, 201, "creating a client", { body: made.body });
      const { client, secret } = made.body;
      const issued = await fetch(`${base(url)}/bot/v1/auth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_id: client.id, client_secret: secret }) });
      const { access_token: token } = await issued.json();
      const giveUp = AbortSignal.timeout(180_000);
      // The room has no session (204) until eve starts the turn the message asked for.
      let stream;
      for (let tries = 0; tries < 30; tries += 1) {
        stream = await fetch(`${base(url)}/bot/v1/rooms/${room}/stream`, { headers: { authorization: `Bearer ${token}` }, signal: giveUp });
        if (stream.status !== 204) break;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      expect(stream.status, 200, "opening the stream with the token");
      const reader = stream.body.getReader();
      // Disable the client while the stream is open; the server must end it.
      const off = await call(`/bot/v1/auth/clients/${encodeURIComponent(client.id)}`, { method: "DELETE" });
      expect(off.status, 200, "disabling the client", { body: off.body });
      const disabledAt = Date.now();
      try {
        while (!(await reader.read()).done) {
          // Heartbeats and events until the server ends it.
        }
      } catch (error) {
        throw new Error(`the stream was still open ${Math.round((Date.now() - disabledAt) / 1000)} s after disabling (${error})`);
      }
      const took = Math.round((Date.now() - disabledAt) / 1000);
      expect(took <= 65, true, `the stream ended ${took} s after disabling (at most 30 s recheck plus slack)`);
      return `ended ${took} s after the client was disabled`;
    },
  },
];
