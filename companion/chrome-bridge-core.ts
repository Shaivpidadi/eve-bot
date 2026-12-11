import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

/** Pure Chrome bridge core: constant-time auth, command queue, long-poll wakeup, and routing. */
export const DEFAULT_HOLD_MS = 15_000;
export const DEFAULT_CONNECTED_WINDOW_MS = 20_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

export interface ChromeCommand {
  readonly id: string;
  readonly op: string;
  readonly args: Record<string, unknown>;
}

export interface BridgeRequest {
  readonly method: string;
  readonly path: string;
  readonly token: string | null | undefined;
  readonly body?: string;
  readonly signal?: AbortSignal;
}

export interface BridgeResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ChromeBridgeCoreOptions {
  readonly token: string;
  readonly holdMs?: number;
  readonly connectedWindowMs?: number;
  readonly now?: () => number;
  readonly makeId?: () => string;
  readonly log?: (line: string) => void;
}

export interface ChromeBridgeCore {
  authorize(headerToken: string | null | undefined): boolean;
  connected(): boolean;
  send(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  poll(options?: { readonly waitMs?: number; readonly signal?: AbortSignal }): Promise<{ readonly commands: ChromeCommand[] }>;
  submitResult(id: string, body: unknown): BridgeResponse;
  handleRequest(request: BridgeRequest): Promise<BridgeResponse>;
  close(): void;
}

/** Constant-time token check (length-independent via SHA-256). */
export function tokenMatches(expected: string, actual: string | null | undefined): boolean {
  if (expected === "" || typeof actual !== "string" || actual === "") return false;
  return timingSafeEqual(createHash("sha256").update(expected, "utf8").digest(), createHash("sha256").update(actual, "utf8").digest());
}

interface PendingCommand {
  readonly command: ChromeCommand;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function createChromeBridgeCore(options: ChromeBridgeCoreOptions): ChromeBridgeCore {
  const token = options.token.trim();
  if (token === "") throw new Error("Chrome bridge requires a non-empty token.");
  const defaultHoldMs = options.holdMs ?? DEFAULT_HOLD_MS;
  const connectedWindowMs = options.connectedWindowMs ?? DEFAULT_CONNECTED_WINDOW_MS;
  const now = options.now ?? (() => Date.now());
  const makeId = options.makeId ?? (() => randomUUID());
  const log = options.log ?? (() => undefined);

  const queue: ChromeCommand[] = [];
  const pending = new Map<string, PendingCommand>();
  let waiter: { finish: (commands: ChromeCommand[]) => void } | null = null;
  let lastPollAt: number | null = null;
  let closed = false;

  const authorize = (headerToken: string | null | undefined): boolean => tokenMatches(token, headerToken);
  const connected = (): boolean => !closed && (waiter !== null || (lastPollAt !== null && now() - lastPollAt <= connectedWindowMs));
  const drainQueue = (): ChromeCommand[] => queue.splice(0, queue.length);

  const flushWaiter = (commands: ChromeCommand[]): void => {
    const active = waiter;
    if (active === null) return;
    waiter = null;
    lastPollAt = now();
    active.finish(commands);
  };

  const send = (op: string, args: Record<string, unknown> = {}, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<unknown> => {
    if (closed) return Promise.reject(new Error("Chrome bridge is closed."));
    const id = makeId();
    const command: ChromeCommand = { id, op, args };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        const idx = queue.findIndex((item) => item.id === id);
        if (idx !== -1) queue.splice(idx, 1);
        log(`chrome command ${op} (${id}) timed out after ${timeoutMs} ms`);
        reject(new Error(`Chrome command "${op}" timed out after ${timeoutMs} ms.`));
      }, timeoutMs);
      pending.set(id, { command, resolve, reject, timer });
      queue.push(command);
      if (waiter !== null) flushWaiter(drainQueue());
    });
  };

  const poll = (pollOptions: { readonly waitMs?: number; readonly signal?: AbortSignal } = {}): Promise<{ readonly commands: ChromeCommand[] }> => {
    lastPollAt = now();
    if (closed || pollOptions.signal?.aborted) return Promise.resolve({ commands: [] });
    if (queue.length > 0) return Promise.resolve({ commands: drainQueue() });
    const waitMs = Math.max(0, Math.min(pollOptions.waitMs ?? defaultHoldMs, defaultHoldMs));
    if (waitMs === 0) return Promise.resolve({ commands: [] });
    if (waiter !== null) flushWaiter([]);

    return new Promise((resolve) => {
      let settled = false;
      const done = (commands: ChromeCommand[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pollOptions.signal?.removeEventListener("abort", onCancel);
        lastPollAt = now();
        resolve({ commands });
      };
      const onCancel = () => {
        if (waiter === current) waiter = null;
        done([]);
      };
      const timer = setTimeout(onCancel, waitMs);
      const current = { finish: done };
      waiter = current;
      pollOptions.signal?.addEventListener("abort", onCancel, { once: true });
    });
  };

  const submitResult = (id: string, body: unknown): BridgeResponse => {
    lastPollAt = now();
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return { status: 400, body: { ok: false, error: "Result body must be a JSON object." } };
    }
    const record = body as { ok?: unknown; result?: unknown; error?: unknown };
    if (typeof record.ok !== "boolean") return { status: 400, body: { ok: false, error: 'Result body must include boolean "ok".' } };
    const entry = pending.get(id);
    if (entry === undefined) return { status: 404, body: { ok: false, error: "Unknown or expired command." } };
    pending.delete(id);
    clearTimeout(entry.timer);
    if (record.ok) entry.resolve(record.result);
    else entry.reject(new Error(typeof record.error === "string" && record.error.trim() !== "" ? record.error : `Chrome command "${entry.command.op}" failed.`));
    return { status: 200, body: { ok: true } };
  };

  const handleRequest = async (request: BridgeRequest): Promise<BridgeResponse> => {
    if (!authorize(request.token)) return { status: 401, body: { ok: false, error: "Unauthorized." } };
    const method = request.method.toUpperCase();
    const pathname = request.path.split("?")[0] ?? request.path;
    if (pathname === "/next") {
      if (method !== "GET") return { status: 405, body: { ok: false, error: "Method not allowed." }, headers: { allow: "GET" } };
      return { status: 200, body: await poll({ signal: request.signal }) };
    }
    const match = /^\/result\/([^/]+)$/.exec(pathname);
    if (match !== null) {
      if (method !== "POST") return { status: 405, body: { ok: false, error: "Method not allowed." }, headers: { allow: "POST" } };
      let id: string;
      try { id = decodeURIComponent(match[1]!); } catch { return { status: 400, body: { ok: false, error: "Malformed command id." } }; }
      let parsed: unknown;
      try { parsed = JSON.parse(request.body ?? ""); } catch { return { status: 400, body: { ok: false, error: "Invalid JSON body." } }; }
      return submitResult(id, parsed);
    }
    return { status: 404, body: { ok: false, error: "Not found." } };
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    flushWaiter([]);
    queue.length = 0;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Chrome bridge closed."));
      pending.delete(id);
    }
  };

  return { authorize, connected, send, poll, submitResult, handleRequest, close };
}
