import type { Access } from "../access";
import { CHARM_ROOM } from "../rooms";
import { roomGeneration } from "../roomstate";
import { callerAddress, rateLimiter } from "../rate-limit";
import { readClient } from "../service-auth";
import { mintToken } from "../service-tokens";
import { heardIn, listDevices, noteHeard, noteLanguage, renameDevice, revokeDevice, verifyDeviceToken, type DeviceRecord } from "./devices";
import { boardHeaders, otaAnswer, socketUrl, type BoardHeaders } from "./ota";
import { activationState, claimCode } from "./pairing";

/**
 * The charm's HTTP routes (docs/plan/charm.md, C2): what the board calls at
 * boot, what its gateway calls to start a session, and Settings → Devices.
 * `agent/channels/ops.ts` registers them; the console ones sit behind its
 * sign-in there.
 */
/** How long the gateway's API token lives; it asks again when it runs out. */
const SESSION_TTL_S = 15 * 60;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const byAddress = rateLimiter(30, 60_000);
/**
 * The gateway calls for every board it holds, all from its one address: a looser limit there
 * (it still stops a token being guessed), and each board's own after its token checks out.
 */
const byGateway = rateLimiter(240, 60_000);
const byDevice = rateLimiter(30, 60_000);
const byBoard = rateLimiter(12, 60_000);
const claims = rateLimiter(5, 10 * 60_000);

function board(request: Request): BoardHeaders | Response {
  if (!byAddress(callerAddress(request))) return json({ error: "Too many requests." }, 429);
  const found = boardHeaders(request.headers);
  if (found === null) return json({ error: "Device-Id and Client-Id are required." }, 400);
  if (!byBoard(found.deviceId.toLowerCase())) return json({ error: "Too many requests." }, 429);
  return found;
}

/** POST /bot/v1/charm/ota: the board's check-version at boot. No sign-in: the board has none yet. */
export async function charmOta(request: Request): Promise<Response> {
  const found = board(request);
  if (found instanceof Response) return found;
  // The board says which language its firmware speaks; the charm's speech to text is told it.
  const body = (await request.json().catch(() => null)) as { language?: unknown } | null;
  await noteLanguage(found.deviceId, found.clientId, body?.language);
  return json(await otaAnswer(found, socketUrl(request)));
}

/** POST /bot/v1/charm/ota/activate: 202 while the code waits to be typed, 200 once paired. */
export async function charmActivate(request: Request): Promise<Response> {
  const found = board(request);
  if (found instanceof Response) return found;
  const state = await activationState(found.deviceId, found.clientId);
  return state === "paired" ? json({ ok: true }) : state === "pending" ? json({ pending: true }, 202) : json({ error: "No pairing in progress; restart the charm." }, 404);
}

/** POST /bot/v1/charm/session: a device token in, a short-lived API token for its gateway out. */
async function deviceOf(request: Request): Promise<DeviceRecord | null> {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "";
  return token === "" ? null : verifyDeviceToken(token);
}

/** POST /bot/v1/charm/heard: the gateway moves the charm's place in its room forward. */
export async function charmHeard(request: Request): Promise<Response> {
  if (!byGateway(callerAddress(request))) return json({ error: "Too many requests." }, 429);
  const device = await deviceOf(request);
  if (device === null) return json({ error: "unauthorized" }, 401);
  if (!byDevice(device.id)) return json({ error: "Too many requests." }, 429);
  const body = (await request.json().catch(() => null)) as { cursor?: unknown } | null;
  if (typeof body?.cursor !== "number" || !Number.isFinite(body.cursor) || body.cursor < 0) return json({ error: "cursor is required" }, 400);
  const generation = await roomGeneration(device.workspaceId, CHARM_ROOM);
  return json({ heard: (await noteHeard(device.workspaceId, device.id, body.cursor, generation)) ?? heardIn(device, generation) ?? 0 });
}

export async function charmSession(request: Request): Promise<Response> {
  if (!byGateway(callerAddress(request))) return json({ error: "Too many requests." }, 429);
  const device = await deviceOf(request);
  const client = device === null ? null : await readClient(device.apiClientId);
  if (device === null || client === null || client.disabled) return json({ error: "unauthorized" }, 401);
  if (!byDevice(device.id)) return json({ error: "Too many requests." }, 429);
  const minted = await mintToken(client, { ttlS: SESSION_TTL_S });
  return json({ workspaceId: device.workspaceId, device: { id: device.id, name: device.name }, room: CHARM_ROOM, token: minted.token, expiresIn: minted.expiresIn, heard: heardIn(device, await roomGeneration(device.workspaceId, CHARM_ROOM)), language: device.language ?? null });
}

/** Settings → Devices, for the signed-in workspace. */
export async function charmDevices(access: Access, request: Request, id?: string): Promise<Response> {
  if (request.method === "GET") return json({ devices: await listDevices(access.workspaceId) });
  if (request.method === "DELETE" && id !== undefined) {
    const device = await revokeDevice(access.workspaceId, id);
    return device === null ? json({ error: "No such device." }, 404) : json({ device });
  }
  const body = (await request.json().catch(() => null)) as { code?: unknown; name?: unknown } | null;
  const name = typeof body?.name === "string" ? body.name : "";
  if (request.method === "PATCH" && id !== undefined) {
    const device = await renameDevice(access.workspaceId, id, name);
    return device === null ? json({ error: "No such device." }, 404) : json({ device });
  }
  if (!claims(access.workspaceId)) return json({ error: "Too many tries; wait ten minutes." }, 429);
  const code = typeof body?.code === "string" ? body.code : "";
  const device = await claimCode({ workspaceId: access.workspaceId, code, name, by: access.user });
  return device === null ? json({ error: "That code is not one a charm is showing, or it has expired." }, 400) : json({ device }, 201);
}
