import { deviceForBoard, noteConnected } from "./devices";
import { startPairing } from "./pairing";
import { defaultTimezone } from "../schedule";

/**
 * The answer to the charm's check-version request at boot
 * (docs/research/charm-spikes.md, C0.3): its socket and token when it is
 * paired, otherwise a code to show. Never `mqtt`, which the firmware would
 * prefer, and no `firmware`, so it never offers an update.
 */
export const CHARM_PATH = "/charm/v1/ws";
/** The local socket server's port (scripts/start.mjs, `npm run charm`): the agent's 4274, plus one. */
export const CHARM_LOCAL_PORT = 4275;

export interface BoardHeaders {
  readonly deviceId: string;
  readonly clientId: string;
}

/** The board's identity headers, or null when either is missing or odd. */
export function boardHeaders(headers: Headers): BoardHeaders | null {
  return boardIds(headers.get("device-id"), headers.get("client-id"));
}

/** A board's identity, from its headers or from what the Mac app read over Bluetooth: null unless both are well formed. */
export function boardIds(device: unknown, client: unknown): BoardHeaders | null {
  const deviceId = typeof device === "string" ? device.trim() : "";
  const clientId = typeof client === "string" ? client.trim() : "";
  if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(deviceId) || !/^[\w-]{8,64}$/.test(clientId)) return null;
  return { deviceId, clientId };
}

/**
 * Where the board opens its socket: this host on Vercel and behind HTTPS (Tailscale Funnel, which opens only
 * 443, 8443 and 10000, carries it on its own path), the local socket server's port on the home network.
 */
export function socketUrl(request: Request, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const url = new URL(request.url);
  const host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || request.headers.get("host") || url.host;
  const secure = (request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", "")) === "https";
  if (env.VERCEL === "1") return `wss://${host}${CHARM_PATH}`;
  // A malformed Host header is the request's own host, not a 500 the board cannot read.
  const hostname = URL.canParse(`http://${host}`) ? new URL(`http://${host}`).hostname : url.hostname;
  // Funnel's public name has no port (443); on the tailnet itself the hub is reached with its port, over plain HTTP.
  const funnel = hostname.endsWith(".ts.net") && URL.canParse(`http://${host}`) && new URL(`http://${host}`).port === "";
  if (secure || funnel) return `wss://${URL.canParse(`http://${host}`) ? host : hostname}${CHARM_PATH}`;
  const bracketed = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return `${secure ? "wss" : "ws"}://${bracketed}:${CHARM_LOCAL_PORT}${CHARM_PATH}`;
}

/** Minutes `zone` is ahead of UTC at `now` (New York in December: -300); 0 for a zone it cannot read. */
export function zoneOffset(zone: string, now: number): number {
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }).formatToParts(now).find((part) => part.type === "timeZoneName")?.value ?? "";
    const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
    return match === null ? 0 : (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
  } catch {
    return 0;
  }
}

// The board's clock is set from this: the owner's timezone (Settings), else the hub's own, never plain UTC.
export async function otaAnswer(board: BoardHeaders, socket: string, now = Date.now(), zone = defaultTimezone()): Promise<Record<string, unknown>> {
  const serverTime = { timestamp: now, timezone_offset: zoneOffset(zone, now) };
  const paired = await deviceForBoard(board.deviceId, board.clientId);
  if (paired !== null) {
    // Its check at boot is the charm reaching the hub: its socket opens only when someone talks to it.
    await noteConnected(paired.record, now, true);
    return { server_time: serverTime, websocket: { url: socket, token: paired.token, version: 1 } };
  }
  const pending = await startPairing(board.deviceId, board.clientId, now);
  return {
    server_time: serverTime,
    activation: {
      code: pending.code,
      message: `eve-bot: enter ${pending.code} in Settings, Devices`,
      challenge: pending.challenge,
      timeout_ms: Math.max(0, pending.expiresAt - now),
    },
  };
}
