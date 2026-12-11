import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { createChromeBridgeCore, type ChromeBridgeCore } from "./chrome-bridge-core";

export {
  createChromeBridgeCore,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_CONNECTED_WINDOW_MS,
  DEFAULT_HOLD_MS,
  tokenMatches,
  type BridgeRequest,
  type BridgeResponse,
  type ChromeBridgeCore,
  type ChromeBridgeCoreOptions,
  type ChromeCommand,
} from "./chrome-bridge-core";

/**
 * Localhost-only HTTP bridge between the Mac companion and the eve Chrome MV3
 * extension (`companion/chrome/`). Binds strictly to 127.0.0.1 and omits CORS
 * headers so web pages cannot read responses or send custom headers.
 */

export const DEFAULT_CHROME_BRIDGE_PORT = 4276;
export const MAX_RESULT_BODY_BYTES = 10 * 1024 * 1024;

export interface StartChromeBridgeOptions {
  readonly port?: number;
  readonly token: string;
  readonly log?: (line: string) => void;
  readonly holdMs?: number;
  readonly connectedWindowMs?: number;
}

export interface ChromeBridge {
  readonly port: number;
  readonly url: string;
  readonly server: Server;
  readonly core: ChromeBridgeCore;
  send(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  connected(): boolean;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJson(res: ServerResponse, status: number, body: Record<string, unknown>, extraHeaders?: Readonly<Record<string, string>>): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...(extraHeaders ?? {}),
  });
  res.end(JSON.stringify(body));
}

/** Starts the Chrome bridge HTTP server bound strictly to 127.0.0.1. */
export async function startChromeBridge(options: StartChromeBridgeOptions): Promise<ChromeBridge> {
  const port = options.port ?? DEFAULT_CHROME_BRIDGE_PORT;
  const log = options.log ?? (() => undefined);
  const core = createChromeBridgeCore({
    token: options.token,
    holdMs: options.holdMs,
    connectedWindowMs: options.connectedWindowMs,
    log,
  });

  const server = createServer((req, res) => {
    const headerToken = typeof req.headers["x-eve-token"] === "string" ? req.headers["x-eve-token"] : null;
    const method = req.method ?? "GET";
    const path = req.url ?? "/";
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abort.abort();
    });

    const run = async () => {
      let body: string | undefined;
      if (method.toUpperCase() === "POST") {
        if (!core.authorize(headerToken)) {
          writeJson(res, 401, { ok: false, error: "Unauthorized." });
          return;
        }
        try {
          body = await readBody(req, MAX_RESULT_BODY_BYTES);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          writeJson(res, message === "Payload too large." ? 413 : 400, { ok: false, error: message });
          return;
        }
      }
      const out = await core.handleRequest({ method, path, token: headerToken, body, signal: abort.signal });
      writeJson(res, out.status, out.body, out.headers);
    };

    void run().catch((error: unknown) => {
      log(`chrome bridge request error: ${error instanceof Error ? error.message : String(error)}`);
      writeJson(res, 500, { ok: false, error: "Internal server error." });
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });

  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  const url = `http://127.0.0.1:${boundPort}`;
  log(`chrome bridge listening on ${url}`);

  const close = async (): Promise<void> => {
    core.close();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return {
    port: boundPort,
    url,
    server,
    core,
    send: (op, args, timeoutMs) => core.send(op, args, timeoutMs),
    connected: () => core.connected(),
    close,
  };
}
