import { upgradeWebSocket, waitUntil } from "@vercel/functions";

import { attachCharm, prepareCharm } from "../../../../../agent/lib/charm/gateway";

/**
 * The charm's socket on Vercel (docs/plan/charm.md, C4.1). A Function holds
 * it for up to `maxDuration` (300 s on Hobby); the session closes itself
 * after 45 s idle and hands a long turn to the outbox at 240 s. The board's
 * token is checked with the hub before upgrading, so a refused board never
 * gets a socket. Locally, Next.js cannot upgrade: the charm talks to the
 * socket server on :4275 (`npm start`, `npm run charm`), which the boot
 * check hands out instead of this route.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  if (process.env.VERCEL !== "1") {
    return Response.json({ error: "Locally the charm connects to the socket server on port 4275 (npm start, or npm run charm)." }, { status: 426 });
  }
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return Response.json({ error: "The charm connects here with a WebSocket." }, { status: 426 });
  }
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "";
  if (token === "") return new Response(null, { status: 401 });
  // The hub is this deployment; on a protected preview, Vercel's automation bypass lets the call through.
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim();
  const prepared = await prepareCharm({
    hubBase: new URL(request.url).origin,
    deviceToken: token,
    ...(bypass ? { headers: { "x-vercel-protection-bypass": bypass } } : {}),
  });
  if (prepared === null) return new Response(null, { status: 401 });
  return upgradeWebSocket((ws) => {
    // The socket ends with the Function: a meeting is saved and carried on before then, and its write-up outlives the socket.
    attachCharm(ws, prepared, fetch, { socketMs: maxDuration * 1000, keep: waitUntil });
  });
}
