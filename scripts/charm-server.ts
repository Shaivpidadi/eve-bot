/**
 * The charm's socket on a local machine (docs/plan/charm.md, C4.2):
 * `upgradeWebSocket` only works inside Vercel's runtime, so here a small
 * `ws` server takes the board's socket at `/charm/v1/ws` and runs the same
 * gateway as the Vercel route. It never opens the store: everything goes
 * through the hub's HTTP API, since PGlite allows one process per directory.
 *
 *   npm run charm -- --hub http://127.0.0.1:3000     (beside `npm run dev`)
 *
 * `npm start` runs it for you, pointed at the agent.
 */
import { createServer } from "node:http";

import { WebSocketServer } from "ws";

import { attachCharm, prepareCharm } from "../agent/lib/charm/gateway";
import { CHARM_LOCAL_PORT, CHARM_PATH } from "../agent/lib/charm/ota";

function option(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1]! : fallback;
}

const hubBase = option("hub", "http://127.0.0.1:3000");
const port = Number(option("port", String(CHARM_LOCAL_PORT)));
const host = option("host", "0.0.0.0");

const server = createServer((request, response) => {
  const ok = request.url === "/health";
  response.writeHead(ok ? 200 : 404, { "content-type": "application/json" });
  response.end(JSON.stringify(ok ? { ok: true, hub: hubBase } : { error: "The charm connects with a WebSocket at /charm/v1/ws." }));
});
const sockets = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

server.on("upgrade", (request, socket, head) => {
  const refuse = (status: number, text: string) => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  if (new URL(request.url ?? "/", "http://local").pathname !== CHARM_PATH) return refuse(404, "Not Found");
  const token = (request.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
  if (token === "") return refuse(401, "Unauthorized");
  prepareCharm({ hubBase, deviceToken: token })
    .then((prepared) => {
      if (prepared === null) return refuse(401, "Unauthorized");
      sockets.handleUpgrade(request, socket, head, (ws) => {
        attachCharm(ws, prepared);
      });
    })
    .catch((error: unknown) => {
      console.error(`[charm] could not reach the hub at ${hubBase}: ${error instanceof Error ? error.message : String(error)}`);
      refuse(502, "Bad Gateway");
    });
});

server.listen(port, host, () => {
  console.log(`[charm] listening on ws://${host}:${port}${CHARM_PATH}, talking to ${hubBase}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    for (const ws of sockets.clients) ws.close(1001, "server stopping");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  });
}
