import type { Access } from "../access";
import { CHARM_ROOM } from "../rooms";
import { roomGeneration } from "../roomstate";
import { callerAddress, rateLimiter } from "../rate-limit";
import { readClient } from "../service-auth";
import { mintToken } from "../service-tokens";
import { heardIn, listDevices, noteBattery, noteConnected, noteHeard, noteLanguage, renameDevice, revokeDevice, verifyDeviceToken, type DeviceRecord } from "./devices";
import { MEETING_ID, meetingParts, saveMeetingPart } from "./meeting";
import { boardHeaders, boardIds, otaAnswer, socketUrl, type BoardHeaders } from "./ota";
import { activationState, claimCode, pairBoard } from "./pairing";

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
/** The Mac app asks every couple of seconds while the charm joins the Wi-Fi. */
const boardPairs = rateLimiter(60, 60_000);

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

/** POST /bot/v1/charm/battery: the gateway passes on the battery the charm reported. */
export async function charmBattery(request: Request): Promise<Response> {
  if (!byGateway(callerAddress(request))) return json({ error: "Too many requests." }, 429);
  const device = await deviceOf(request);
  if (device === null) return json({ error: "unauthorized" }, 401);
  if (!byDevice(device.id)) return json({ error: "Too many requests." }, 429);
  const body = (await request.json().catch(() => null)) as { level?: unknown; charging?: unknown } | null;
  if (typeof body?.level !== "number" || !Number.isFinite(body.level)) return json({ error: "level is required" }, 400);
  await noteBattery(device, body.level, body.charging === true);
  return json({ ok: true });
}

/**
 * /bot/v1/charm/notes: a meeting's parts, one per connection (a Vercel socket lasts 300 s).
 * POST keeps the part a connection recorded; GET ?meeting= gives back those kept so far.
 */
export async function charmNotes(request: Request): Promise<Response> {
  if (!byGateway(callerAddress(request))) return json({ error: "Too many requests." }, 429);
  const device = await deviceOf(request);
  if (device === null) return json({ error: "unauthorized" }, 401);
  if (!byDevice(device.id)) return json({ error: "Too many requests." }, 429);
  if (request.method === "GET") {
    const meeting = new URL(request.url).searchParams.get("meeting") ?? "";
    if (!MEETING_ID.test(meeting)) return json({ error: "meeting is required" }, 400);
    return json({ parts: await meetingParts(device.workspaceId, device.id, meeting) });
  }
  const body = (await request.json().catch(() => null)) as { meeting?: unknown; n?: unknown; seconds?: unknown; transcript?: unknown } | null;
  const meeting = typeof body?.meeting === "string" ? body.meeting : "";
  if (typeof body?.n !== "number" || typeof body.seconds !== "number" || typeof body.transcript !== "string") return json({ error: "meeting, n, seconds and transcript are required" }, 400);
  const saved = await saveMeetingPart(device.workspaceId, device.id, meeting, { n: body.n, seconds: body.seconds, transcript: body.transcript });
  return saved ? json({ ok: true }) : json({ error: "Not a meeting part." }, 400);
}

export async function charmSession(request: Request): Promise<Response> {
  if (!byGateway(callerAddress(request))) return json({ error: "Too many requests." }, 429);
  const device = await deviceOf(request);
  const client = device === null ? null : await readClient(device.apiClientId);
  if (device === null || client === null || client.disabled) return json({ error: "unauthorized" }, 401);
  if (!byDevice(device.id)) return json({ error: "Too many requests." }, 429);
  await noteConnected(device);
  const minted = await mintToken(client, { ttlS: SESSION_TTL_S });
  return json({ workspaceId: device.workspaceId, device: { id: device.id, name: device.name }, room: CHARM_ROOM, token: minted.token, expiresIn: minted.expiresIn, heard: heardIn(device, await roomGeneration(device.workspaceId, CHARM_ROOM)), language: device.language ?? null, first: device.heard === undefined });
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

/**
 * POST /bot/v1/charm/devices/board: the Mac app, signed in as the owner, pairs the charm it
 * just set up over Bluetooth by the identity it read there (decision 0006). 202 until the
 * charm has asked the hub, 201 once paired, 200 when it already was.
 */
export async function charmPairBoard(access: Access, request: Request): Promise<Response> {
  if (!boardPairs(access.workspaceId)) return json({ error: "Too many requests." }, 429);
  const body = (await request.json().catch(() => null)) as { deviceId?: unknown; clientId?: unknown; name?: unknown } | null;
  const board = boardIds(body?.deviceId, body?.clientId);
  if (board === null) return json({ error: "deviceId and clientId are required." }, 400);
  const name = typeof body?.name === "string" ? body.name : "";
  const result = await pairBoard({ workspaceId: access.workspaceId, ...board, name, by: access.user });
  if (result === "waiting") return json({ waiting: true }, 202);
  if (result === null) return json({ error: "That charm is paired with another workspace." }, 409);
  return json({ device: result.device, already: result.already }, result.already ? 200 : 201);
}
