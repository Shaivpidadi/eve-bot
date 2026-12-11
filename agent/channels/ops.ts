import { noteSpoken } from "../lib/mac/cards";
import { createRequire } from "node:module";
import { join } from "node:path";

import { DELETE, GET, PATCH, POST, PUT, SessionStrandedError, defineChannel, type RouteHandlerArgs } from "eve/channels";
import { parseAnswers } from "eve/client";
import type { SessionAuthContext } from "eve/context";

import { authenticate, hasSignedInCookie, sessionCookie, setStoredName, signedInCookie, tokensConfigured, type Access, type Gate, workspaceForToken } from "../lib/access";
import { record } from "../lib/activity";
import { ENGINE_LABELS, ENGINES, engineOf, engineRefusal, isEngine } from "../lib/engines";
import { artifactBytes, readArtifact } from "../lib/artifacts";
import { buildBoard } from "../lib/board";
import { findBot, getBot, hireBot, isHq, isReservedName, listBots, patchBot, RESERVED_NAME_REFUSAL, retireBot } from "../lib/bots";
import { computerMode, localComputer, vercelCredentialsError } from "../lib/computer-config";
import * as computer from "../lib/computer/http";
import { clearHandovers, finishHandover, forgetBot, handoverBelongsTo, teamScreen } from "../lib/computer/screens";
import { cancelJobRun, describeInterruption, interruptVia, within } from "../lib/cancel";
import { forgetGeneration } from "../lib/computer-backup";
import { computerControl } from "../lib/computer/control";
import { stopRunCommands } from "../lib/computer/shell";
import { chargeComputerRuntimeSoon } from "../lib/computer-spend";
import { getJob, isRoutine, listJobs, listOpenJobs, rescheduleJob } from "../lib/jobs";
import { listRecipes, removeRecipe } from "../lib/recipes";
import { type Day, DAYS, defaultTimezone, isSchedule, type Schedule } from "../lib/schedule";
import { FIELDS as MEMORY_FIELDS, forget as forgetMemory, isMemoryKind, isMemorySlot, MEMORY_SLOTS, pin as pinMemory, readEntries, readFields, remember, restore as restoreMemory, revive as reviveMemory, rewrite as rewriteMemory, setField, SLOTS as MEMORY_SLOT_COPY } from "../lib/memory";
import { CATALOG } from "../lib/catalog";
import { addConnector, completeOAuth, confirmGuessedReads, disconnectOAuth, getConnector, listConnectors, needsConnect, OAUTH_CALLBACK_PATH, publicConnector, recheckConnector, removeConnector, replaceKey, startOAuth, updateConnector } from "../lib/connectors";
import { hostIsProtected, PROBE_MARKER, PROBE_PATH, requestHost } from "../lib/protection";
import { botIdForRoom, HQ_ROOM, isRoomName, roomAddress, roomAttributes, roomForBot, TELEGRAM_ROOM } from "../lib/rooms";
import { getRoomState, isWedged, WEDGED_AFTER_MS, type RoomState, noteAnswered, noteBranch, noteSent, pendingToShow, resetRoom, staleMacApprovals, restartRoomFrom, roomGeneration } from "../lib/roomstate";
import { buildId, overrideBuildId } from "../lib/build";
import { dispatchDue } from "../lib/dispatch";
import { deliverNotes } from "../lib/teammail";
import { isInternal, noteOrigin } from "../lib/self";
import { isProjectWorker, workerEverySeconds, workerTick } from "../lib/worker";
import { storeStatsLine } from "../lib/store/stats";
import { rateLimiter } from "../lib/rate-limit";
import { connectFromEnv, connectOptions, connectTelegram, disconnectTelegram, readTelegramLink, repairTelegram, sendToPairedChat, statusOf, telegramChatFor, TelegramError } from "../lib/telegram";
import telegram from "./telegram";
import { ensureTelegramPolling } from "../lib/telegram-poll";
import { gatewayCatalog } from "../lib/gateway-models";
import { customEndpoint } from "../lib/models";
import { dockerReady, modelsReady } from "../lib/setup-probe";
import { endpointCatalog, modelsEditable, modelsReport, saveModelSettings, settingsInput } from "../lib/model-settings";
import { effectiveEnv, liveEnv, saveSettings, settingsReport, workerPaused } from "../lib/settings/store";
import type { SettingDef } from "../lib/settings/registry";
import { acceptTrigger, recentTriggers, TRIGGER_PATH, verifiedTrigger } from "../lib/triggers";
import { sessionIsGone } from "../lib/gone";
import { worldIsLocal } from "../lib/world";
import { foldUntil } from "../lib/branch";
import { inThread } from "../lib/events";
import { writeIntro } from "../lib/intro";
import { templateById } from "../lib/templates";
import { MAX_PROPOSED, proposeRoster } from "../lib/roster";
import { crashRun, qaEnabled } from "../lib/qa";
import { rewind } from "../lib/rewind";
import { exportEnabled, exportTo } from "../lib/store/transfer";
import { PassThrough, Readable } from "node:stream";
import { version as appVersion } from "../../package.json";
import { handsFor } from "../lib/hands";
import { probeStore, store } from "../lib/store";
import { usageReport } from "../lib/usage-report";
import { charmAddress } from "../lib/charm/address";
import { charmActivate, charmBattery, charmDevices, charmHeard, charmNotes, charmOta, charmPairBoard, charmSession } from "../lib/charm/routes";
import { readPrefs, savePrefs } from "../lib/push-prefs";
import { deviceName, flushPushQueue, isBrowserSubscription, sendPush, subscribe, subscriptions, unsubscribe, vapidKeys } from "../lib/push";
import { latestRun, startUpdate, UpdateError } from "../lib/updater";
import { builtFrom, updateLink, versionReport } from "../lib/version";
import { guardStream } from "../lib/stream-guard";

/**
 * The ops channel: how people and machines reach the team.
 *
 * A "room" is a conversation address — HQ's desk, or one bot's own thread.
 * Sending to a room resumes that room's durable session, so a bot's work, its
 * approvals, and the operator's replies all stay in one thread no matter which
 * side started it. Rooms are addressed per workspace, and the workspace comes
 * from the caller's token, never from the request.
 *
 * `receive` is what makes this channel a valid target for schedules: it is how
 * the dispatcher wakes a room every minute without a human in the loop.
 */

const MAX_MESSAGE_CHARS = 20_000;
/** How often an idle thread stream sends a blank line so nothing in between drops it. */
const STREAM_HEARTBEAT_MS = 15_000;
const SECURITY_HEADERS = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
    },
  });

const denied = (gate: Extract<Gate, { ok: false }>) => json({ error: gate.error }, gate.status);

const POLICY_TOOLS = 200;

/** Token requests: 30 a minute per address and 10 per client id, per instance. */
const tokenByAddress = rateLimiter(30, 60_000);
const tokenByClient = rateLimiter(10, 60_000);

/**
 * Corrections to what a connector's tools do, from the console.
 *
 * Only "read" and "write" are accepted, and only for plausible tool names, so
 * a typo cannot quietly become a third kind of permission nothing checks.
 */
/** `{ toolName: true | false }`, or null when the body carries nothing usable. */
function toolsPatch(value: unknown): Record<string, boolean> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const out: Record<string, boolean> = {};
  for (const [tool, on] of Object.entries(value as Record<string, unknown>)) if (typeof on === "boolean" && tool.trim() !== "") out[tool] = on;
  return Object.keys(out).length === 0 ? null : out;
}

function policyPatch(value: unknown): Record<string, "read" | "write"> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const patch: Record<string, "read" | "write"> = {};
  for (const [tool, effect] of Object.entries(value as Record<string, unknown>).slice(0, POLICY_TOOLS)) {
    if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(tool)) continue;
    if (effect === "read" || effect === "write") patch[tool] = effect;
  }
  return Object.keys(patch).length === 0 ? null : patch;
}

/** The console is the Next.js app; sign-in outcomes send the browser back to its pages. */
const seeOther = (location: string, cookies: readonly string[] = []) => {
  const headers = new Headers({ location });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
};

/**
 * Moves a wedged room to a fresh session and lets go of the old one, bounded,
 * because on eve 0.58 the old session may not answer a cancel either. The
 * thread is kept; only the address changes. Records what happened in the feed.
 */
async function restartWedgedRoom(
  workspaceId: string,
  room: string,
  attachSession: (sessionId: string) => { cancel(options?: { turnId?: string }): Promise<unknown> },
  why: "wedged" | "gone" | "branch" = "wedged",
  /** The generation the caller found stuck; another sender's restart since then is left as it is. Omitted: restart regardless. */
  seen?: number,
): Promise<{ generation: number; restarted: boolean }> {
  const old = (await getRoomState(workspaceId, room))?.sessionId ?? null;
  const { generation, restarted } = await restartRoomFrom(workspaceId, room, seen);
  if (!restarted) return { generation, restarted };   // someone else restarted it a moment ago: its session is already let go
  if (old !== null) {
    await within(attachSession(old).cancel(), 5_000).catch(() => undefined);
  }
  const botId = botIdForRoom(room);
  const bot = botId === null ? null : await getBot(workspaceId, botId);
  await record({
    workspaceId,
    kind: "bot.updated",
    botId: bot?.id ?? null,
    text:
      why === "branch"
        ? `${bot === null ? "HQ's desk" : `${bot.name}'s thread`} went back to an earlier message; the conversation carries on from there.`
        : why === "gone"
        ? `${bot === null ? "HQ's desk" : `${bot.name}'s thread`} moved to a fresh session after the server restarted; the conversation carries on.`
        : `${bot === null ? "HQ's desk" : `${bot.name}'s thread`} stopped answering and was restarted; the last message was sent again.`,
    data: { room, generation, restarted: true, ...(why === "wedged" ? {} : { reason: why === "gone" ? "session-gone" : "branch" }) },
  }).catch(() => undefined);
  return { generation, restarted };
}

type Sender = (address: string) => { send: (message: string, options: { auth: SessionAuthContext }) => Promise<{ readonly sessionId: string }> };
type Attacher = (sessionId: string) => { cancel(options?: { turnId?: string }): Promise<unknown> };

/**
 * Sends into a room, and when its session is gone, moves the room to a fresh
 * one (earlier sessions kept, so the thread still reads back and the new session
 * picks up the conversation) and sends once more.
 */
async function sendToRoom(
  from: Sender,
  attachSession: Attacher,
  workspaceId: string,
  room: string,
  message: string,
  auth: SessionAuthContext,
): Promise<{ readonly sessionId: string; readonly moved: boolean }> {
  const seen = await roomGeneration(workspaceId, room);
  try {
    return { sessionId: (await from(await addressOf(workspaceId, room)).send(message, { auth })).sessionId, moved: false };
  } catch (error) {
    if (!sessionIsGone(error)) throw error;
    await restartWedgedRoom(workspaceId, room, attachSession, "gone", seen);
    return { sessionId: (await from(await addressOf(workspaceId, room)).send(message, { auth })).sessionId, moved: true };
  }
}

/**
 * Hires one Bot from what a person filled in: a name, a job and how it works,
 * and optionally a template, which brings its skills, emoji and introduction.
 * A Bot without a template gets skills from the request (short words only) and
 * its introduction written in the background.
 */
async function hireFromForm(
  access: Access,
  body: Record<string, unknown> | null,
  waitUntil: (work: Promise<unknown>) => void,
): Promise<{ bot: { id: string; name: string; room: string } } | { error: string; status: 400 | 409 }> {
  const name = text(body?.name, 1, 40);
  const role = text(body?.role, 1, 120);
  const persona = text(body?.persona, 20, 4_000);
  if (name === null || role === null || persona === null) {
    return { error: "A name (1–40), a job (1–120), and how it should work (20–4000 characters) are required.", status: 400 };
  }
  if (isReservedName(name)) return { error: RESERVED_NAME_REFUSAL, status: 409 };
  const clash = await findBot(access.workspaceId, name);
  if (clash !== null) return { error: `${clash.name} is already on the team.`, status: 409 };
  // What runs its jobs: eve unless the person picked an engine the owner turned on (see lib/engines).
  const engine = body?.engine === undefined || body.engine === "eve" ? "eve" : isEngine(body.engine) ? body.engine : null;
  if (engine === null) return { error: `engine must be one of ${ENGINES.join(", ")}.`, status: 400 };
  const engineRefused = engineRefusal(engine, { workspaceId: access.workspaceId, env: await effectiveEnv(access.workspaceId) });
  if (engineRefused !== null) return { error: engineRefused, status: 400 };
  const template = templateById(body?.template);
  const skills = Array.isArray(body?.skills)
    ? body.skills.filter((skill): skill is string => typeof skill === "string" && /^[a-z][a-z -]{0,19}$/.test(skill)).slice(0, 8)
    : [];
  const bot = await hireBot({
    workspaceId: access.workspaceId,
    hiredBy: access.user,
    name,
    role,
    persona,
    engine,
    ...(template === null
      ? skills.length > 0
        ? { skills }
        : {}
      : { emoji: template.emoji, skills: [...new Set([...template.skills, ...skills])], intro: template.intro }),
  });
  if (template === null) waitUntil(writeIntro(bot).catch(() => null));
  return { bot: { id: bot.id, name: bot.name, room: roomForBot(bot.id) } };
}

/** Whether a setting means anything here: the computer it is about, or the worker this deployment runs. */
/** Whether "Update now" may run here: the owner of a copy Vercel builds from GitHub, with a token in Settings. */
async function updateReady(owner: boolean): Promise<{ ok: true; token: string; repo: { owner: string; slug: string } } | { ok: false; status: 400 | 403; error: string }> {
  if (!owner) return { ok: false, status: 403, error: "Only this deployment's owner can update it." };
  const repo = builtFrom();
  if (repo === null || !updateLink().runsItself) return { ok: false, status: 400, error: "This deployment does not update itself from the console; see docs/updating.md." };
  const token = (await effectiveEnv()).BOT_UPDATE_TOKEN?.trim();
  if (!token) return { ok: false, status: 400, error: "Add a GitHub token in Settings (Updates) to update from here." };
  return { ok: true, token, repo };
}

/** Whether a package can be loaded from this server's own node_modules. */
function installed(name: string): boolean {
  try {
    createRequire(join(process.cwd(), "package.json")).resolve(name);
    return true;
  } catch {
    return false;
  }
}

/** The saved Vercel deploy hook, when it is one: an https address on Vercel's own deploy-hook endpoint, and nothing else. */
function deployHook(env: Readonly<Record<string, string | undefined>>): string | null {
  const value = env.BOT_DEPLOY_HOOK?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "api.vercel.com" && url.pathname.startsWith("/v1/integrations/deploy/") ? url.toString() : null;
  } catch {
    return null;
  }
}

function settingApplies(def: SettingDef): boolean {
  if (def.where === "copy") return updateLink().runsItself;
  if (def.where === "vercel-computer") return computerMode() === "vercel";
  if (def.where === "local-computer") return computerMode() === "local";
  if (def.where === "vercel") return process.env.VERCEL === "1";
  if (def.where === "standalone") return process.env.VERCEL !== "1";
  if (def.where === "worker") return /^(1|true|on|yes)$/i.test(process.env.BOT_WORKER?.trim() ?? "");
  if (def.where === "gateway") return customEndpoint() === null;
  if (def.where === "endpoint") return customEndpoint() !== null;
  if (def.where === "fenced-computer") return computerMode() === "vercel" || localComputer() === "microsandbox";
  return true;
}

/** This deployment's public address, for redirect URIs: the configured one, else what the request came in on. */
function publicOrigin(request: Request): string {
  // Settings (Server) over the environment.
  const configured = liveEnv().BOT_PUBLIC_URL?.trim();
  if (configured) return configured.replace(/\/$/, "");
  const url = new URL(request.url);
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", "");
  const host = requestHost(request) ?? url.host;
  return `${proto}://${host}`;
}

const SWEEP_EVERY_MS = 60_000;
let lastSweepAt = 0;

/** The app itself, acting in a room: what a schedule sends as. */
/**
 * Hands the runtime's message to a room (a teammate's note, a due job's
 * wake-up), as the runtime (see `teammail.ts`). The Telegram room is the
 * paired chat, reached through the Telegram channel; with none paired, HQ's
 * desk takes it.
 */
const sendInto =
  (from: Sender, attachSession: Attacher, to: RouteHandlerArgs["to"]) =>
  async (workspaceId: string, room: string, message: string): Promise<void> => {
    if (room === TELEGRAM_ROOM) {
      const chat = await telegramChatFor(workspaceId);
      if (chat !== null) {
        await to(telegram, chat).send(message, { auth: runtimePrincipal(workspaceId, room) });
        return;
      }
      room = HQ_ROOM;
    }
    await sendToRoom(from, attachSession, workspaceId, room, message, runtimePrincipal(workspaceId, room));
    await noteSent(workspaceId, room).catch(() => undefined);
  };

function runtimePrincipal(workspaceId: string, room: string): SessionAuthContext {
  return {
    attributes: roomAttributes(workspaceId, room),
    authenticator: "app",
    principalId: "eve:app",
    principalType: "runtime",
  };
}

function principal(access: Access, room: string): SessionAuthContext {
  return {
    attributes: { ...roomAttributes(access.workspaceId, room), ...(access.profile.source === "none" ? {} : { name: access.profile.name }) },
    authenticator: "bot-console",
    principalId: access.user,
    principalType: "user",
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function text(value: unknown, min: number, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= min && trimmed.length <= max ? trimmed : null;
}

/** A valid room name, and for a bot's thread, a bot on this workspace's roster. */
async function resolveRoom(access: Access, raw: string | undefined): Promise<string | Response> {
  if (raw === undefined || !isRoomName(raw)) return json({ error: "invalid room" }, 400);
  // HQ's Telegram conversation lives in the chat, not in a console thread.
  if (raw === TELEGRAM_ROOM) return json({ error: "That conversation is in Telegram." }, 404);
  const botId = botIdForRoom(raw);
  if (botId !== null && (await getBot(access.workspaceId, botId)) === null) {
    return json({ error: "no such bot" }, 404);
  }
  return raw;
}

/**
 * The console's answers as eve's: it names a request by `requestId` (the
 * interaction's id) and still says "cancel" for eve's old Deny.
 */
/**
 * Denies the Mac approvals in a room that waited too long (roomstate, MAC_APPROVAL_TTL_MS), before
 * anyone is shown them or queues behind them: what nobody answered for half an hour never runs.
 */
async function denyStaleMacApprovals(from: RouteHandlerArgs["from"], access: Access, room: string, state: RoomState | null, denied: string[] = []): Promise<RoomState | null> {
  const stale = staleMacApprovals(state?.pending ?? [], Date.now());
  if (stale.length === 0) return state;
  denied.push(...stale.map((entry) => entry.prompt));
  await from(await addressOf(access.workspaceId, room)).respond(stale.map((entry) => ({ interactionId: entry.requestId, optionId: "deny", text: "Nobody answered in time, so it was not done." })), { auth: principal(access, room) });
  await noteAnswered(access.workspaceId, room, stale.map((entry) => ({ requestId: entry.requestId, optionId: "deny" })));
  return getRoomState(access.workspaceId, room);
}

function asAnswers(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((entry: unknown) => {
    if (!isRecord(entry)) return entry;
    // `spoken` (the charm's transcribed words) is the hub's, recorded below for a destructive Mac action; eve never sees it.
    const { requestId, interactionId, optionId, spoken: _spoken, ...rest } = entry;
    return { ...rest, interactionId: interactionId ?? requestId, ...(optionId === undefined ? {} : { optionId: optionId === "cancel" ? "deny" : optionId }) };
  });
}

/** How to read a session's events: eve 0.84's fixed session handle. */
type SessionReadable = { readonly id?: string; stream(options?: { startIndex?: number; follow?: boolean; signal?: AbortSignal }): AsyncIterable<unknown> };

/**
 * How many lines a session that is no longer the room's recorded, read once:
 * an earlier session's history does not change. The last event's line, plus
 * one, the same way `foldUntil` counts it, so the thread's keys agree.
 */
const recordedLengths = new Map<string, number>();
async function recordedLength(session: SessionReadable): Promise<number> {
  const id = session.id ?? "";
  const known = recordedLengths.get(id);
  if (known !== undefined) return known;
  const length = await countRecorded(session);
  if (id !== "") recordedLengths.set(id, length);
  return length;
}

/** The room's stream length while a turn is open there (see `isWedged`); nothing otherwise. */
async function openTurnLength(
  state: RoomState | null,
  resolveSession: (address: string) => Promise<SessionReadable | undefined>,
  attachSession: (sessionId: string) => SessionReadable,
  workspaceId: string,
  room: string,
): Promise<number | undefined> {
  if (state?.active !== true || !state.sessionId) return undefined;
  const live = await resolveSession(await addressOf(workspaceId, room)).catch(() => undefined);
  // Unreadable is unknown, not empty: an empty count would make a working turn look stalled.
  return readLength(live ?? attachSession(state.sessionId));
}

/** How many lines a session has recorded so far; not cached, so it suits a live session. */
async function countRecorded(session: SessionReadable): Promise<number> {
  // Unreadable: count it as empty rather than block the thread.
  return (await readLength(session)) ?? 0;
}

async function readLength(session: SessionReadable): Promise<number | undefined> {
  let length = 0;
  try {
    for await (const event of session.stream({ startIndex: -1, follow: false })) {
      const line = (event as { meta?: { position?: { line?: number } } }).meta?.position?.line;
      if (typeof line === "number") length = Math.max(length, line + 1);
    }
  } catch {
    return undefined;
  }
  return length;
}

/** A session's recorded events, read once to the end. */
const streamOf = (session: SessionReadable): AsyncIterable<unknown> => session.stream({ startIndex: 0, follow: false });

/** The room's current session address: its generation changes each time it is started over. */
const addressOf = async (workspaceId: string, room: string): Promise<string> =>
  roomAddress(workspaceId, room, await roomGeneration(workspaceId, room));

export default defineChannel<undefined, void, { workspaceId: string; room: string }>({
  // A bot is mid-job more often than not; queueing keeps a new instruction from
  // cancelling the turn that is reporting the last one.
  turnPolicy: "queue",

  routes: [
    /** Signs the browser console in. The token goes into an HttpOnly cookie. */
    POST("/bot/v1/session", async (request) => {
      if (!tokensConfigured()) return seeOther("/bot");
      let token = "";
      try {
        const value = (await request.formData()).get("token");
        token = typeof value === "string" ? value.trim() : "";
      } catch {
        token = "";
      }
      if (token === "" || workspaceForToken(token) === null) return seeOther("/bot/login?error=invalid");
      return seeOther("/bot", [sessionCookie(token, request), signedInCookie(true, request)]);
    }),

    POST("/bot/v1/session/end", async (request) =>
      seeOther("/bot/login", [sessionCookie(null, request), signedInCookie(false, request)]),
    ),

    /** Reaches the app only when nothing stands in front of it; see `lib/protection.ts`. */
    GET(PROBE_PATH, async () =>
      new Response(PROBE_MARKER, {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS },
      }),
    ),

    /** What a new deployment still needs, for the setup page. Yes-or-no answers only. */
    GET("/bot/v1/setup", async (request) => {
      const onVercel = process.env.VERCEL === "1";
      const host = requestHost(request);
      const backend = computerMode();
      const driver = store().name;
      return json({
        platform: onVercel ? "vercel" : "local",
        protected: onVercel && host !== null ? await hostIsProtected(host) : null,
        tokens: tokensConfigured(),
        storage: {
          driver,
          // A database is ready when it answers (connected, migrated); Blob when it has credentials.
          ready:
            driver === "postgres" || driver === "pglite"
              ? (await probeStore()).ok
              : driver !== "vercel-blob" || Boolean(process.env.BLOB_STORE_ID || process.env.BLOB_READ_WRITE_TOKEN),
        },
        // A local computer is ready when Docker answers (a microsandbox VM needs no daemon); see lib/setup-probe.ts.
        computer: {
          backend,
          ready: backend === "vercel" ? vercelCredentialsError() === null : localComputer() !== "docker" || (await dockerReady()),
        },
        models: await modelsReady(),
      });
    }),

    /** Everything the console needs: the roster with presence, and the feed. */
    GET("/bot/v1/state", async (request, { attachSession, from, waitUntil, to }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      void noteOrigin(request);
      const after = new URL(request.url).searchParams.get("after");
      // The console polls this every few seconds, so teammates' notes to each other go out here.
      waitUntil(deliverNotes(sendInto(from, attachSession, to), { workspaceId: gate.access.workspaceId }).catch(() => 0));
      // Pushes waiting for a retry go out with the console's poll too, so they need no background worker.
      waitUntil(flushPushQueue().catch(() => 0));
      ensureTelegramPolling();
      const board = await buildBoard(gate.access.workspaceId, {
        ...(after !== null && !Number.isNaN(Date.parse(after)) ? { after } : {}),
      });
      const response = json({ ...board, user: gate.access.user, profile: gate.access.profile });
      // Someone signed in before the home page knew to send them here gets the marker now (see signedInCookie).
      if (!hasSignedInCookie(request)) response.headers.append("set-cookie", signedInCookie(true, request));
      return response;
    }),

    /**
     * The server asking itself to deliver its outbox (see lib/self.ts): a job's
     * wake-up or a teammate's note, from a workflow that cannot reach a room.
     */
    POST("/bot/v1/internal/flush", async (request, { attachSession, from, waitUntil, to }) => {
      if (!(await isInternal(request))) return json({ error: "not found" }, 404);
      waitUntil(deliverNotes(sendInto(from, attachSession, to)).catch(() => 0));
      return json({ flushing: true }, 202);
    }),

    /**
     * The tools of a Claude Code or Codex run on the owner's plan (see
     * lib/engines/local.ts), as an MCP server the CLI reaches from the team's
     * computer: JSON-RPC over HTTP, one answer per request. Only a running
     * run's secret gets in, and each tool still checks the job's run itself.
     */
    POST("/bot/v1/engine/mcp", async (request) => {
      const secret = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "";
      const { runForSecret } = await import("../lib/engines/local-run");
      const run = await runForSecret(secret);
      if (run === null) return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "This run has stopped, or never was." } }, 401);
      const message = (await readJson(request)) as { id?: unknown; method?: unknown; params?: Record<string, unknown> } | null;
      const id = message?.id ?? null;
      const reply = (result: unknown) => json({ jsonrpc: "2.0", id, result });
      const method = typeof message?.method === "string" ? message.method : "";
      // Notifications get no answer.
      if (message?.id === undefined || method.startsWith("notifications/")) return new Response(null, { status: 202 });
      const { HOST_TOOLS } = await import("../lib/engines/host-tools");
      if (method === "initialize") {
        const asked = typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : "2025-06-18";
        return reply({ protocolVersion: asked, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "eve-bot", version: appVersion } });
      }
      if (method === "ping") return reply({});
      if (method === "tools/list") return reply({ tools: HOST_TOOLS.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })) });
      if (method === "tools/call") {
        const name = typeof message.params?.name === "string" ? message.params.name : "";
        const tool = HOST_TOOLS.find((candidate) => candidate.name === name);
        if (tool === undefined) return json({ jsonrpc: "2.0", id, error: { code: -32602, message: `No tool ${name}.` } });
        const text = await tool
          .execute(message.params?.arguments ?? {}, { ctx: { runId: run.runId, config: { workspaceId: run.workspaceId, jobId: run.jobId } } })
          .catch((error: unknown) => JSON.stringify({ ok: false, message: error instanceof Error ? error.message : String(error) }));
        let failed = false;
        try {
          failed = (JSON.parse(text) as { ok?: unknown }).ok === false;
        } catch {
          // Not JSON: a plain answer.
        }
        return reply({ content: [{ type: "text", text }], isError: failed });
      }
      return json({ jsonrpc: "2.0", id, error: { code: -32601, message: `${method} is not offered here.` } });
    }),

    /**
     * The background worker's pass (see lib/worker.ts): the watchdog's work, asked
     * for every 30 seconds by this project's own Vercel Daemon, or by the server.
     */
    /** Whether any charm is paired, for `npm start`, which starts the charm's socket server only then. Internal only. */
    POST("/bot/v1/internal/charm", async (request) => {
      if (!(await isInternal(request))) return json({ error: "not found" }, 404);
      const { anyCharmPaired } = await import("../lib/charm/devices");
      return json({ paired: await anyCharmPaired().catch(() => false) });
    }),

    POST("/bot/v1/internal/tick", async (request, { attachSession, from, to }) => {
      if (!(await isProjectWorker(request)) && !(await isInternal(request))) return json({ error: "not found" }, 404);
      // The daemon takes its pace from the answer, so Settings change it without a redeploy.
      const everySeconds = workerEverySeconds(await effectiveEnv());
      if (await workerPaused()) return json({ ok: true, paused: true, due: 0, dispatched: 0, notes: 0, everySeconds });
      // A token from the environment connects on the first pass; a laptop's bot is polled from here on.
      await connectFromEnv().catch(() => null);
      ensureTelegramPolling();
      const outcome = await workerTick(sendInto(from, attachSession, to));
      if (outcome.dispatch.due > 0 || outcome.notes > 0) {
        console.log(`[bot] worker: ${outcome.dispatch.due} due, ${outcome.dispatch.dispatched} dispatched, ${outcome.notes} notes, ${outcome.dispatch.ms}ms`);
      }
      const conflicts = storeStatsLine();
      if (conflicts !== null) console.log(conflicts);
      return json({ ok: true, ...outcome.dispatch, notes: outcome.notes, slow: outcome.slow, everySeconds });
    }),

    /**
     * Events from connected apps, forwarded by Vercel Connect (see lib/triggers.ts).
     * Only Connect's token for this project and environment gets in; each delivery
     * is kept once before the answer, since Connect does not send it again.
     */
    POST(TRIGGER_PATH, async (request) => {
      const body = await request.text();
      if (!(await verifiedTrigger(request, body))) return new Response(null, { status: 401 });
      try {
        const { fresh, receipt } = await acceptTrigger(request.headers, body);
        console.log(`[bot] trigger: ${receipt.provider} ${receipt.headers["linear-event"] ?? ""} ${receipt.id}${fresh ? "" : " (repeat)"}`);
        return new Response(null, { status: 204 });
      } catch {
        return new Response(null, { status: 503 });
      }
    }),

    /**
     * Every setting the caller may see, with its value and where it comes from
     * (see lib/settings). Tenants see only their own workspace's.
     */
    GET("/bot/v1/settings", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      return json({ ...(await settingsReport(gate.access, process.env, settingApplies)), canRebuild: gate.access.owner && deployHook(await effectiveEnv()) !== null });
    }),

    /**
     * Rebuild now: asks Vercel, through the deployment's deploy hook, for a
     * fresh build, so settings that wait for one (the spend caps, the engines)
     * apply without a trip to the dashboard. Owner only; the hook is saved
     * sealed in Settings, and only a Vercel deploy hook address is called.
     */
    POST("/bot/v1/settings/rebuild", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      if (!gate.access.owner) return json({ error: "Only this deployment's owner can rebuild it." }, 403);
      const hook = deployHook(await effectiveEnv());
      if (hook === null) return json({ error: "No deploy hook is set (Settings, Updates)." }, 400);
      const answer = await fetch(hook, { method: "POST", signal: AbortSignal.timeout(20_000) }).catch(() => null);
      if (answer === null || !answer.ok) return json({ error: `Vercel did not take the rebuild${answer === null ? "" : ` (${answer.status})`}. Check the deploy hook.` }, 502);
      await record({ workspaceId: gate.access.workspaceId, kind: "bot.updated", botId: null, text: `${gate.access.user} asked Vercel for a rebuild, so saved settings that wait for one apply.` }).catch(() => undefined);
      return json({ ok: true });
    }),

    /** Saves changes ({ "BOT_…": value or null }); deployment settings need the owner. */
    PUT("/bot/v1/settings", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      const changes = body?.changes;
      if (typeof changes !== "object" || changes === null || Array.isArray(changes)) return json({ error: 'Send { "changes": { "BOT_…": value or null } }.' }, 400);
      // A world the server cannot load would stop it starting: only one that is installed here is saved.
      const world = (changes as Record<string, unknown>).BOT_WORKFLOW_WORLD;
      if (typeof world === "string" && world.trim() !== "" && !installed(world.trim())) {
        return json({ error: `${world.trim()} is not installed on this server. Install it first (npm i ${world.trim()}), then choose it here.` }, 400);
      }
      const saved = await saveSettings({ workspaceId: gate.access.workspaceId, owner: gate.access.owner, by: gate.access.user }, changes as Record<string, unknown>);
      if (!saved.ok) return json({ error: saved.error }, saved.status);
      return json({ ...(await settingsReport(gate.access, process.env, settingApplies)), canRebuild: gate.access.owner && deployHook(await effectiveEnv()) !== null });
    }),

    /** The models each role runs on, AI Gateway's list, and the free-only switch (see lib/model-settings.ts). */
    GET("/bot/v1/models", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      return json(await modelsReport(gate.access.workspaceId));
    }),

    /** Saves the workspace's model choices; a change applies from the next turn and the next run, within about 30 seconds. */
    PUT("/bot/v1/models", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      if (!modelsEditable()) return json({ error: "Models are set by this deployment and cannot be changed here." }, 403);
      const input = settingsInput(await readJson(request));
      if (input === null) return json({ error: "Send { freeOnly?: boolean, roles?: { hq|standard|quick|deep|helper: model id or null } }." }, 400);
      const saved = await saveModelSettings(gate.access.workspaceId, input, gate.access.user, customEndpoint() === null ? await gatewayCatalog() : await endpointCatalog());
      if (!saved.ok) return json({ error: saved.error }, 422);
      return json(await modelsReport(gate.access.workspaceId));
    }),

    /**
     * The latest events connected apps sent, as received: deployment-wide, not
     * per workspace, so only on a QA deployment until events are routed.
     */
    GET("/bot/v1/hooks/recent", async (request) => {
      if (!qaEnabled()) return json({ error: "not found" }, 404);
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      return json({ events: await recentTriggers() });
    }),

    POST("/bot/v1/rooms/:room/messages", async (request, { attachSession, from, params, resolveSession, waitUntil, to }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      void noteOrigin(request);
      const room = await resolveRoom(gate.access, params.room);
      if (room instanceof Response) return room;

      const body = await readJson(request);
      const message = body?.message;
      if (typeof message !== "string" || message.trim() === "") {
        return json({ error: "message is required" }, 400);
      }
      if (message.length > MAX_MESSAGE_CHARS) return json({ error: "message is too long" }, 413);

      // The watchdog, for whoever sends next: a thread whose last message never
      // started a turn is restarted before this one goes in, so an API caller
      // who never sees the console is not stuck behind a dead session.
      const { workspaceId } = gate.access;
      const state = await denyStaleMacApprovals(from, gate.access, room, await getRoomState(workspaceId, room)).catch(() => getRoomState(workspaceId, room));
      const line = await openTurnLength(state, resolveSession, attachSession, workspaceId, room);
      const recovered = isWedged(state, Date.now(), WEDGED_AFTER_MS, line) && (await restartWedgedRoom(workspaceId, room, attachSession, "wedged", state?.generation ?? 0), true);

      const { sessionId, moved } = await sendToRoom(from, attachSession, workspaceId, room, message, principal(gate.access, room));
      await noteSent(workspaceId, room, undefined, recovered || moved ? null : (line ?? null)).catch(() => undefined);
      waitUntil(deliverNotes(sendInto(from, attachSession, to), { workspaceId }).catch(() => 0));
      return json({ room, sessionId, ...(recovered || moved ? { recovered: true } : {}) });
    }),

    /**
     * Gets the room's session ready while the person is still typing its first
     * message (eve's `create()`): the durable run and its inbox are up by the
     * time the message is sent, so a new or started-over thread answers sooner.
     * It runs no turn, and everything a session does when it starts (the
     * thread's history, a branch's conversation) still happens with the first
     * message. A room that already has a session is left as it is. Best effort:
     * a room it cannot prepare is prepared by its first message, as before.
     */
    POST("/bot/v1/rooms/:room/prewarm", async (request, { from, params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const room = await resolveRoom(gate.access, params.room);
      if (room instanceof Response) return room;
      try {
        const { created, session } = await from(await addressOf(gate.access.workspaceId, room)).create({ auth: principal(gate.access, room) });
        return json({ room, sessionId: session.id, created });
      } catch (error) {
        // A stranded or vanished owner: the first message moves the room to a fresh session, as it always has.
        if (SessionStrandedError.is(error) || sessionIsGone(error)) return json({ room, sessionId: null, created: false });
        throw error;
      }
    }),

    /**
     * The watchdog, pulled by the console: the thread accepted a message and
     * never started a turn. Moves the room to a fresh session, keeps what the
     * person saw, and sends the message again. Refused while the thread is
     * answering, so a slow reply is never cut off.
     */
    POST("/bot/v1/rooms/:room/recover", async (request, { attachSession, from, params, resolveSession }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const room = await resolveRoom(gate.access, params.room);
      if (room instanceof Response) return room;
      const { workspaceId } = gate.access;
      const body = await readJson(request);
      const message = typeof body?.message === "string" && body.message.trim() !== "" && body.message.length <= MAX_MESSAGE_CHARS ? body.message : null;

      const state = await getRoomState(workspaceId, room);
      const line = await openTurnLength(state, resolveSession, attachSession, workspaceId, room);
      if (!isWedged(state, Date.now(), WEDGED_AFTER_MS, line)) return json({ error: "The thread is answering; nothing to recover." }, 409);
      const { generation, restarted } = await restartWedgedRoom(workspaceId, room, attachSession, "wedged", state?.generation ?? 0);
      // Two Recovers at once (a double click, two tabs): only the one that restarted it sends the message again, or it would run twice.
      if (!restarted) return json({ room, recovered: true, generation, sessionId: null, redelivered: false });
      let sessionId: string | null = null;
      if (message !== null) {
        const delivery = await from(await addressOf(workspaceId, room)).send(message, { auth: principal(gate.access, room) });
        await noteSent(workspaceId, room).catch(() => undefined);
        sessionId = delivery.sessionId;
      }
      return json({ room, recovered: true, generation, sessionId, redelivered: message !== null });
    }),

    /**
     * Takes a thread back to one of its messages and carries on from there. The
     * room moves to a fresh session that starts from the conversation up to that
     * message (see instructions/earlier.ts); what was said after it stays
     * readable on the old branch, and jobs the thread started after it keep
     * going and are listed, so nothing continues unseen. Refused while the
     * thread is answering.
     */
    POST("/bot/v1/rooms/:room/fork", async (request, { attachSession, params, resolveSession }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const room = await resolveRoom(gate.access, params.room);
      if (room instanceof Response) return room;
      const { workspaceId } = gate.access;
      const body = await readJson(request);
      const eventId = typeof body?.eventId === "string" && /^e\d{1,9}_\d{1,6}$/.test(body.eventId) ? body.eventId : null;
      if (eventId === null) return json({ error: "eventId is required" }, 400);

      const state = await getRoomState(workspaceId, room);
      if (state?.active === true) return json({ error: "The thread is answering; branch once it is done." }, 409);
      const live = await resolveSession(await addressOf(workspaceId, room));
      const current = live?.id ?? state?.sessionId ?? null;
      const thread = [...(state?.sessions ?? []).filter((id) => id !== current), ...(current === null ? [] : [current])];
      const point = await foldUntil(thread, (id) => streamOf(attachSession(id)), eventId);
      if (point === null) return json({ error: "That message is not in this thread." }, 404);

      const at = new Date().toISOString();
      const later = (await listJobs(workspaceId, { limit: 200 })).filter((job) => job.room === room && job.createdAt > point.eventAt);
      const jobs = later.map((job) => ({ id: job.id, title: job.title, status: job.status }));
      await noteBranch(workspaceId, room, { eventId, eventAt: point.eventAt, at, by: gate.access.user, jobs }, point.messages);
      const { generation } = await restartWedgedRoom(workspaceId, room, attachSession, "branch");
      return json({ room, branched: true, generation, eventAt: point.eventAt, messages: point.messages.length, jobs });
    }),

    /**
     * Answers a pending approval or question.
     *
     * A plain message does not resolve one: it starts a new turn while the
     * request stays pending. Structured responses are keyed by the
     * `interactionId` of the `interaction.opened` fact (the console calls it
     * `requestId`), which is what lets a bot that asked hours ago pick up
     * exactly where it parked.
     */
    POST("/bot/v1/rooms/:room/respond", async (request, { from, params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const room = await resolveRoom(gate.access, params.room);
      if (room instanceof Response) return room;

      const body = await readJson(request);
      let answers;
      try {
        answers = parseAnswers(asAnswers(body?.responses));
      } catch (error) {
        return json(
          {
            error: "responses must be [{ requestId, optionId?, text? }]",
            detail: error instanceof Error ? error.message : String(error),
          },
          400,
        );
      }
      if (answers.length === 0) return json({ error: "no responses" }, 400);
      // The words a person spoke to approve (the charm sends them; a tap sends none): a destructive Mac action needs them (docs/mac.md).
      for (const entry of Array.isArray(body?.responses) ? (body.responses as unknown[]) : []) {
        if (!isRecord(entry) || typeof entry.spoken !== "string" || entry.spoken.trim() === "") continue;
        const id = entry.interactionId ?? entry.requestId;
        if (typeof id === "string") await noteSpoken(id, entry.spoken);
      }

      const delivery = await from(await addressOf(gate.access.workspaceId, room)).respond(answers, {
        auth: principal(gate.access, room),
      });
      const answered = answers.map((answer) => ({ requestId: answer.interactionId, ...(answer.optionId === undefined ? {} : { optionId: answer.optionId }) }));
      await noteAnswered(gate.access.workspaceId, room, answered);
      await clearHandovers(gate.access.workspaceId, answered.map((answer) => answer.requestId));
      return json({ room, sessionId: delivery.sessionId, answered: answers.length });
    }),

    POST("/bot/v1/rooms/:room/cancel", async (request, { from, params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const room = await resolveRoom(gate.access, params.room);
      if (room instanceof Response) return room;
      return json(await from(await addressOf(gate.access.workspaceId, room)).cancel());
    }),

    /**
     * Starts a room over. Stops its turn and the background work it started,
     * cancels the one-off jobs asked for in it, and retires its session, so the
     * next message opens a fresh one with no history. The bot, its routines,
     * playbook and files, and the team's sign-ins are left as they are.
     */
    POST("/bot/v1/rooms/:room/reset", async (request, { attachSession, from, params, resolveSession }) => {
      try {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const room = await resolveRoom(gate.access, params.room);
      if (room instanceof Response) return room;
      const { workspaceId, user } = gate.access;
      // Starting over is a change of address, not a negotiation with the old
      // session: the room's generation is bumped first, so the next message opens a
      // fresh session and the console's stream finds nothing to replay. Whatever
      // eve can do to the old session and the jobs' sessions happens after, bounded,
      // because on eve 0.58 a session reset can hang and the person is waiting.
      const address = await addressOf(workspaceId, room);
      const live = await resolveSession(address).catch(() => undefined);
      const recorded = (await getRoomState(workspaceId, room))?.sessionId ?? null;
      const generation = await resetRoom(workspaceId, room);

      const quietly = (work: Promise<unknown>) => work.catch(() => undefined);

      const cancelledJobs: string[] = [];
      // The teammate's own session holds its open requests, such as a cost-limit
      // card, so each job's sessions are stopped with it: the run's bound one and
      // the one the job records, which is all a run that never called job_brief
      // has (see cancelJobRun).
      const interrupt = interruptVia(attachSession, "Room reset");
      for (const job of await listOpenJobs(workspaceId)) {
        if (job.room !== room || isRoutine(job)) continue;
        const cancelled = await cancelJobRun(workspaceId, job.id, { interrupt, stopCommands: stopRunCommands });
        if (!cancelled.ok) continue;
        cancelledJobs.push(job.id);
      }
      const old = [...new Set([live?.id ?? null, recorded].filter((id): id is string => id !== null))];
      // The one-off jobs were cancelled above. eve 0.79's cancel stops the turn and
      // every task still working; a routine waiting for its next cycle is an idle
      // task and keeps its schedule (see run_job).
      for (const id of old) await quietly(within(attachSession(id).cancel()));
      // eve's own reset of the old address is left to finish, or not, on its own.
      void quietly(from(address).reset({ reason: `Started over from the console by ${user}` }));
      const reset = { status: `generation ${generation}` };

      const botId = botIdForRoom(room);
      const bot = botId === null ? null : await getBot(workspaceId, botId);
      if (bot !== null) {
        const screen = await teamScreen(workspaceId);
        if (screen !== null && handoverBelongsTo(screen.handover ?? null, bot.id, cancelledJobs)) {
          await finishHandover(screen.n);
        }
      }
      await record({
        workspaceId,
        kind: "bot.updated",
        botId: bot?.id ?? null,
        text: `${user} started ${bot === null ? "HQ's desk" : `${bot.name}'s thread`} over.`,
      });
      return json({ room, reset: reset.status, sessions: old, cancelledJobs });
      } catch (error) {
        // A failed reset must say why; the console shows this in the thread.
        const message = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
        console.error(`[bot] reset failed: ${message}`);
        return json({ error: `Could not start over: ${message.split("\n")[0]}`, detail: message.slice(0, 2_000) }, 500);
      }
    }),

    /**
     * Where a room's thread ends now, in the stream's own cursor (earlier
     * sessions, then the current one). A reader that starts there sees only
     * what comes next: the charm reads its turn's reply this way (plan C1.5).
     */
    GET("/bot/v1/rooms/:room/length", async (request, { attachSession, from, params, resolveSession }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const room = await resolveRoom(gate.access, params.room);
      if (room instanceof Response) return room;
      const live = await resolveSession(await addressOf(gate.access.workspaceId, room));
      const expired: string[] = [];   // denied just now for waiting too long: the charm says so once
      const state = await denyStaleMacApprovals(from, gate.access, room, await getRoomState(gate.access.workspaceId, room), expired).catch(() => getRoomState(gate.access.workspaceId, room));
      const sessionId = live?.id ?? state?.sessionId ?? null;
      let length = 0;
      for (const id of (state?.sessions ?? []).filter((id) => id !== sessionId)) length += await recordedLength(attachSession(id));
      if (sessionId !== null) length += await countRecorded(live ?? attachSession(sessionId));
      // What still waits on a person here (approvals, questions), so a client that was away can offer it (the charm).
      const pending = pendingToShow(state?.pending ?? []);
      return json({ room, length, pending, ...(expired.length > 0 ? { expired } : {}) });
    }),

    /**
     * Follows a room's conversation as NDJSON, from `startIndex`. Addressed by
     * room rather than session id, so a caller can only read threads in its
     * own workspace. `x-bot-session` tells the reader when the room moved to a
     * new session and its cursor no longer applies.
     */
    GET("/bot/v1/rooms/:room/stream", async (request, { attachSession, params, resolveSession }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const room = await resolveRoom(gate.access, params.room);
      if (room instanceof Response) return room;
      const none = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

      // The room's live session, or the last one it had once that session
      // ended, so the thread still reads back. The fallback id comes from this
      // workspace's own room record, never from the request.
      const live = await resolveSession(await addressOf(gate.access.workspaceId, room));
      const state = await getRoomState(gate.access.workspaceId, room);
      const sessionId = live?.id ?? state?.sessionId ?? null;
      // Right after a branch the room has earlier sessions and no current one
      // until the next message; the thread still reads back meanwhile.
      if (sessionId === null && (state?.sessions ?? []).length === 0) return none();
      const session = live ?? (sessionId === null ? null : attachSession(sessionId));
      // The thread's earlier sessions are read back first, as recorded, so a new
      // session never empties it; the reader's cursor runs across all of them,
      // and the first session names the thread (see roomstate.ts).
      const earlier = (state?.sessions ?? []).filter((id) => id !== sessionId);
      // Never empty: with no current session, there is at least one earlier one.
      const threadId = earlier[0] ?? sessionId ?? "";

      const requested = Number(new URL(request.url).searchParams.get("startIndex") ?? 0);
      const startIndex = Number.isInteger(requested) && requested >= 0 ? requested : 0;

      // A reader at the tail of a quiet thread waits for the next event, which can
      // be minutes away. The headers go out at once, so the reader learns which
      // session it is following, and a blank line every so often keeps the dev
      // proxy and any load balancer from dropping the idle connection; the console
      // skips blank lines. eve hands the event stream over only once it has
      // something to say, so it is opened inside the response, not before it.
      const encoder = new TextEncoder();
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let open = true;
      let unguard: () => void = () => {};
      const ndjson = new ReadableStream<Uint8Array>({
        start(controller) {
          // Aborted when the reader leaves or its API token stops holding; ends eve's reader too.
          const reading = new AbortController();
          const stop = () => {
            open = false;
            clearInterval(heartbeat);
            unguard();
          };
          // A stream opened with an API token ends when the token expires or its client is disabled.
          unguard = guardStream(gate.access, () => {
            stop();
            reading.abort();
            try {
              controller.close();
            } catch {
              // Already closed.
            }
          });
          heartbeat = setInterval(() => {
            if (!open) return;
            try {
              controller.enqueue(encoder.encode("\n"));
            } catch {
              stop();
            }
          }, STREAM_HEARTBEAT_MS);
          request.signal.addEventListener("abort", stop, { once: true });
          // Headers leave with the first byte, so the reader sees `x-bot-session` straight away.
          controller.enqueue(encoder.encode("\n"));

          void (async () => {
            try {
              request.signal.addEventListener("abort", () => reading.abort(), { once: true });
              // Each event goes out with its place in the thread (see `inThread`), so the reader's cursor runs across sessions.
              const pipe = async (events: AsyncIterable<unknown>, offset: number): Promise<number> => {
                let next = 0;
                for await (const event of events) {
                  if (!open) break;
                  const placed = inThread(event as never, offset);
                  if (placed.cursor !== undefined) next = placed.cursor - offset;
                  controller.enqueue(encoder.encode(`${JSON.stringify(placed)}\n`));
                }
                return next;
              };
              let skip = startIndex;
              let offset = 0;
              for (const id of earlier) {
                if (!open) return;
                const length = await recordedLength(attachSession(id));
                if (skip >= length) {
                  skip -= length;
                  offset += length;
                  continue;
                }
                await pipe(attachSession(id).stream({ startIndex: skip, follow: false, signal: reading.signal }), offset);
                skip = 0;
                offset += length;
              }
              if (session === null) return;
              try {
                const read = await pipe(session.stream({ startIndex: skip, signal: reading.signal }), offset);
                skip = Math.max(skip, read);
              } catch (error) {
                // A session an older eve made is stranded: its history still reads, without following.
                if (!SessionStrandedError.is(error)) throw error;
                await pipe(session.stream({ startIndex: skip, follow: false, signal: reading.signal }), offset);
              }
            } catch {
              // The session is gone or the reader left; either way the stream ends.
            } finally {
              clearInterval(heartbeat);
              unguard();
              if (open) {
                open = false;
                try {
                  controller.close();
                } catch {
                  // Already closed by the reader going away.
                }
              }
            }
          })();
        },
        cancel() {
          open = false;
          clearInterval(heartbeat);
          unguard();
        },
      });

      return new Response(ndjson, {
        headers: {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-store",
          "x-bot-session": threadId,
          ...SECURITY_HEADERS,
        },
      });
    }),

    /** Hire from the console: a name, a job, and how it should work. */
    POST("/bot/v1/bots", async (request, { waitUntil }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      const hired = await hireFromForm(gate.access, body, waitUntil);
      if ("error" in hired) return json({ error: hired.error }, hired.status);
      return json({ bot: hired.bot }, 201);
    }),

    /**
     * "Describe your team": proposes Bots for what the person says they need,
     * with the quick model. Creates nothing; the console shows the proposal and
     * hires the ones the person keeps through the batch route.
     */
    POST("/bot/v1/bots/propose", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      const need = text(body?.need, 10, 2_000);
      if (need === null) return json({ error: "Say what you need help with, in a sentence or two (10–2000 characters)." }, 400);
      const team = (await listBots(gate.access.workspaceId)).map((bot) => ({ name: bot.name, role: bot.role }));
      try {
        return json({ bots: await proposeRoster(gate.access.workspaceId, need, team) });
      } catch (error) {
        return json({ error: `Could not propose a team: ${error instanceof Error ? error.message : String(error)}` }, 502);
      }
    }),

    /** Hires several Bots at once, each as the single route would; one that cannot be hired does not stop the rest. */
    POST("/bot/v1/bots/batch", async (request, { waitUntil }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      const list = Array.isArray(body?.bots) ? body.bots.slice(0, MAX_PROPOSED) : null;
      if (list === null || list.length === 0) return json({ error: "bots must be a non-empty list" }, 400);
      const hired: { id: string; name: string; room: string }[] = [];
      const skipped: { name: string; error: string }[] = [];
      for (const entry of list) {
        const outcome = await hireFromForm(gate.access, isRecord(entry) ? entry : {}, waitUntil);
        if ("error" in outcome) skipped.push({ name: isRecord(entry) && typeof entry.name === "string" ? entry.name : "?", error: outcome.error });
        else hired.push(outcome.bot);
      }
      return json({ hired, skipped }, hired.length > 0 ? 201 : 400);
    }),

    /**
     * Pause or resume a Bot, or edit its profile: name, job, and how it should
     * work. Retiring stays a conversation, because it needs approval.
     */
    PATCH("/bot/v1/bots/:botId", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const workspaceId = gate.access.workspaceId;
      const botId = params.botId;
      const body = await readJson(request);
      const status = body?.status;
      if (status !== undefined && status !== "active" && status !== "paused") {
        return json({ error: 'status must be "active" or "paused"' }, 400);
      }
      const name = body?.name === undefined ? undefined : text(body.name, 1, 40);
      const role = body?.role === undefined ? undefined : text(body.role, 1, 120);
      const persona = body?.persona === undefined ? undefined : text(body.persona, 20, 4_000);
      if (name === null || role === null || persona === null) {
        return json(
          { error: "A name (1–40), a job (1–120), and how it should work (20–4000 characters) are required." },
          400,
        );
      }
      // Roster placement from the row menu: pin, section, hide. Preferences, so no activity is recorded.
      const pinned = body?.pinned === undefined ? undefined : body.pinned === true;
      const hidden = body?.hidden === undefined ? undefined : body.hidden === true;
      const section =
        body?.section === undefined ? undefined : body.section === null || body.section === "" ? null : text(body.section, 1, 40);
      if (section === null && body?.section !== null && body?.section !== "") {
        return json({ error: "A section name is 1–40 characters." }, 400);
      }
      const placement = pinned !== undefined || hidden !== undefined || section !== undefined;
      // What runs its jobs from the next one on, checked as at hiring (see lib/engines).
      const engine = body?.engine === undefined ? undefined : isEngine(body.engine) ? body.engine : null;
      if (engine === null) return json({ error: `engine must be one of ${ENGINES.join(", ")}.` }, 400);
      if (engine !== undefined) {
        const refused = engineRefusal(engine, { workspaceId, env: await effectiveEnv(workspaceId) });
        if (refused !== null) return json({ error: refused }, 400);
      }
      if (status === undefined && name === undefined && role === undefined && persona === undefined && engine === undefined && !placement) {
        return json({ error: "nothing to change" }, 400);
      }
      const before = botId === undefined || isHq(botId) ? null : await getBot(workspaceId, botId);
      if (before === null) return json({ error: "no such bot" }, 404);
      if (name !== undefined && isReservedName(name)) return json({ error: RESERVED_NAME_REFUSAL }, 409);
      if (name !== undefined) {
        // Bots are addressed by name, so two with the same name would be ambiguous.
        const clash = await findBot(workspaceId, name);
        if (clash !== null && clash.id !== before.id) return json({ error: `${clash.name} is already on the team.` }, 409);
      }

      const bot = await patchBot(workspaceId, before.id, (current) => ({
        ...current,
        status: status ?? current.status,
        name: name ?? current.name,
        role: role ?? current.role,
        persona: persona ?? current.persona,
        ...(pinned === undefined ? {} : { pinned }),
        ...(hidden === undefined ? {} : { hidden }),
        ...(section === undefined ? {} : { section }),
        ...(engine === undefined ? {} : { engine }),
      }));
      if (bot === null) return json({ error: "no such bot" }, 404);
      const changes = [
        engine === undefined || engineOf(before) === engine ? null : `${bot.name} now runs on ${ENGINE_LABELS[engine]}.`,
        before.name === bot.name ? null : `${before.name} is now called ${bot.name}.`,
        before.role === bot.role && before.persona === bot.persona ? null : `${bot.name}'s profile was updated.`,
        before.status === bot.status ? null : `${bot.name} was ${bot.status === "paused" ? "paused" : "resumed"}.`,
      ].filter((line) => line !== null);
      if (changes.length > 0) {
        await record({ workspaceId, kind: "bot.updated", botId: bot.id, text: changes.join(" ") });
      }
      return json({ bot: { id: bot.id, name: bot.name, role: bot.role, status: bot.status } });
    }),

    /**
     * A copy of a Bot: same job, instructions, skills, and playbook, its own
     * name and a fresh thread. For a second specialist, or a variant to try.
     */
    POST("/bot/v1/bots/:botId/duplicate", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const workspaceId = gate.access.workspaceId;
      const source = params.botId === undefined || isHq(params.botId) ? null : await getBot(workspaceId, params.botId);
      if (source === null) return json({ error: "no such bot" }, 404);
      const taken = new Set((await listBots(workspaceId)).map((bot) => bot.name.toLowerCase()));
      let name = `${source.name} copy`.slice(0, 40);
      for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${source.name} copy ${n}`.slice(0, 40);
      const hired = await hireBot({ workspaceId, hiredBy: gate.access.user, name, role: source.role, persona: source.persona });
      const bot =
        (await patchBot(workspaceId, hired.id, (current) => ({
          ...current,
          emoji: source.emoji,
          skills: [...source.skills],
          playbook: [...source.playbook],
          ...(source.section === undefined || source.section === null ? {} : { section: source.section }),
        }))) ?? hired;
      await record({ workspaceId, kind: "bot.updated", botId: bot.id, text: `${bot.name} was created as a copy of ${source.name}.` });
      return json({ bot: { id: bot.id, name: bot.name, room: roomForBot(bot.id) } }, 201);
    }),

    /**
     * Remove a Bot from the console, the way `retire_bot` does from a thread: its
     * open one-off jobs are cancelled, its playbook goes with it, and a handover it
     * was waiting on is over. The console confirms with the person first.
     */
    DELETE("/bot/v1/bots/:botId", async (request, { attachSession, params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const workspaceId = gate.access.workspaceId;
      if (params.botId !== undefined && isHq(params.botId)) return json({ error: "HQ runs the team and cannot be removed." }, 400);
      const bot = params.botId === undefined ? null : await getBot(workspaceId, params.botId);
      if (bot === null) return json({ error: "no such bot" }, 404);
      const open = (await listOpenJobs(workspaceId)).filter((job) => job.botId === bot.id);
      const cancelled: string[] = [];
      const interrupt = interruptVia(attachSession, `${bot.name} was removed`);
      for (const job of open) {
        const outcome = await cancelJobRun(workspaceId, job.id, { interrupt, stopCommands: stopRunCommands });
        if (outcome.ok) cancelled.push(job.id);
      }
      await retireBot(workspaceId, bot.id);
      await forgetBot(workspaceId, bot.id);
      await record({
        workspaceId,
        kind: "bot.retired",
        botId: bot.id,
        text: `${bot.name} was removed by ${gate.access.user}. ${cancelled.length} open job(s) cancelled.`,
      });
      return json({ removed: true, bot: { id: bot.id, name: bot.name }, cancelledJobs: cancelled });
    }),

    // The team's computer (see lib/computer/http.ts). Each Bot has a screen with a
    // desktop people can watch and take over; Files move things on and off the computer.

    /** The still frame of a Bot's screen. Never wakes the computer. */
    /** Which EVE Bot this is, and whether the original has a newer one. */
    /**
     * Push-to-talk (plan V2): a recording in, its words out. The console shows
     * them, and sends them as an ordinary message once the person agrees.
     */
    /** Whether push-to-talk goes through the server here (Settings, Voice). */
    GET("/bot/v1/voice", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const { speechConfig } = await import("../lib/speech/index");
      return json({ on: speechConfig(await effectiveEnv(gate.access.workspaceId)) !== null });
    }),

    /** A charm reply from a turn that called no tool: did it say an action was starting now? (agent/lib/charm/promised.ts) */
    POST("/bot/v1/charm/promised", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      const reply = typeof body?.reply === "string" ? body.reply : "";
      const { promisedAction } = await import("../lib/charm/promised");
      const promised = await promisedAction(gate.access.workspaceId, reply);
      // A mistake caught: HQ learns a rule from it, in the background, so it is not made again.
      if (promised) {
        const { learnFromMistake } = await import("../lib/lessons");
        void learnFromMistake(gate.access.workspaceId, { hq: true }, `Speaking on the charm, you replied "${reply.trim().slice(0, 400)}" but called no tool in that turn, so nothing started, though the person was told it was happening.`);
      }
      return json({ promised });
    }),

    POST("/bot/v1/voice/transcribe", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const { AUDIO_TYPES, LIMITS, speechConfig, speechFor, SpeechError } = await import("../lib/speech/index");
      const config = speechConfig(await effectiveEnv(gate.access.workspaceId));
      if (config === null) return json({ error: "Voice is off. Turn it on in Settings, Voice." }, 400);
      const mime = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (!(AUDIO_TYPES as readonly string[]).includes(mime)) return json({ error: `Send a recording (${AUDIO_TYPES.join(", ")}).` }, 400);
      if (Number(request.headers.get("content-length") ?? 0) > LIMITS.audioBytes) return json({ error: "That recording is too long; keep it under two minutes." }, 413);
      const audio = new Uint8Array(await request.arrayBuffer());
      // A caller that knows the language says so (the charm: ?language=en); otherwise the provider guesses.
      const language = new URL(request.url).searchParams.get("language") ?? "";
      // Told this workspace's names (its Bots, Macs, the folders worked in), so "eve-bot" is not heard as "eBot".
      const prompt = await (await import("../lib/speech/vocabulary")).vocabularyFor(gate.access.workspaceId);
      try {
        return json(await (await speechFor(config)).transcribe(audio, request.headers.get("content-type") ?? mime, { prompt, ...(/^[a-z]{2,3}$/.test(language) ? { language } : {}) }));
      } catch (error) {
        return error instanceof SpeechError ? json({ error: error.message }, error.status) : json({ error: "Could not transcribe that." }, 502);
      }
    }),

    /**
     * Words in, speech out (plan C3.1): MP3, or Ogg Opus for the charm. The
     * provider's key stays here; the charm's gateway calls this rather than
     * the provider.
     */
    POST("/bot/v1/voice/speak", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const { LIMITS, speechConfig, speechFor, SpeechError } = await import("../lib/speech/index");
      const config = speechConfig(await effectiveEnv(gate.access.workspaceId));
      if (config === null) return json({ error: "Voice is off. Turn it on in Settings, Voice." }, 400);
      const body = await readJson(request);
      const text = typeof body?.text === "string" ? body.text.trim() : "";
      if (text === "") return json({ error: "text is required" }, 400);
      if (text.length > LIMITS.speakChars) return json({ error: `Keep it under ${LIMITS.speakChars} characters.` }, 413);
      try {
        const { audio, mime } = await (await speechFor(config)).speak(text, { format: body?.format === "opus" ? "opus" : "mp3" });
        return new Response(audio.slice(), { headers: { "content-type": mime, "cache-control": "no-store", ...SECURITY_HEADERS } });
      } catch (error) {
        return error instanceof SpeechError ? json({ error: error.message }, error.status) : json({ error: "Could not speak that." }, 502);
      }
    }),

    /** The charm (docs/plan/charm.md): its boot check, pairing and gateway session, then Settings → Devices. */
    POST("/bot/v1/charm/ota", (request) => charmOta(request)),
    POST("/bot/v1/charm/ota/activate", (request) => charmActivate(request)),
    POST("/bot/v1/charm/session", (request) => charmSession(request)),
    POST("/bot/v1/charm/heard", (request) => charmHeard(request)),
    POST("/bot/v1/charm/battery", (request) => charmBattery(request)),
    POST("/bot/v1/charm/notes", (request) => charmNotes(request)),
    GET("/bot/v1/charm/notes", (request) => charmNotes(request)),
    GET("/bot/v1/charm/devices", async (request) => {
      const gate = await authenticate(request);
      return gate.ok ? charmDevices(gate.access, request) : denied(gate);
    }),
    POST("/bot/v1/charm/devices", async (request) => {
      const gate = await authenticate(request);
      return gate.ok ? charmDevices(gate.access, request) : denied(gate);
    }),
    /** The hub address a charm is given at pairing to work from anywhere (Tailscale Funnel), or null. */
    GET("/bot/v1/charm/address", async (request) => {
      const gate = await authenticate(request);
      return gate.ok ? Response.json({ ota: await charmAddress() }, { headers: { "cache-control": "no-store" } }) : denied(gate);
    }),
    POST("/bot/v1/charm/devices/board", async (request) => {
      const gate = await authenticate(request);
      return gate.ok ? charmPairBoard(gate.access, request) : denied(gate);
    }),
    PATCH("/bot/v1/charm/devices/:id", async (request, { params }) => {
      const gate = await authenticate(request);
      return gate.ok ? charmDevices(gate.access, request, params.id) : denied(gate);
    }),
    DELETE("/bot/v1/charm/devices/:id", async (request, { params }) => {
      const gate = await authenticate(request);
      return gate.ok ? charmDevices(gate.access, request, params.id) : denied(gate);
    }),

    /** API clients (docs/http.md) for the signed-in workspace: made, listed, disabled from the console (never with a token); a secret is shown once. */
    GET("/bot/v1/auth/clients", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const { listClients } = await import("../lib/service-auth");
      return json({ clients: await listClients(gate.access.workspaceId) });
    }),

    POST("/bot/v1/auth/clients", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      const { createClient, isScope } = await import("../lib/service-auth");
      const scopes = Array.isArray(body?.scopes) ? body.scopes.filter(isScope) : [];
      try {
        const made = await createClient({ workspaceId: gate.access.workspaceId, name: typeof body?.name === "string" ? body.name : "", scopes, by: gate.access.user });
        return json(made, 201);
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
    }),

    DELETE("/bot/v1/auth/clients/:clientId", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const { disableClient } = await import("../lib/service-auth");
      const client = await disableClient(gate.access.workspaceId, params.clientId ?? "");
      return client === null ? json({ error: "no such client" }, 404) : json({ client });
    }),

    /** A paired Mac's companion (docs/mac.md, decision 0004), signed in as an API client: hello, poll, and each result. */
    POST("/bot/v1/hands/mac/hello", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const clientId = gate.access.token?.clientId;
      if (clientId === undefined) return json({ error: "A Mac signs in with an API client's token." }, 403);
      const { hello, macNotice } = await import("../lib/mac/hands");
      const mac = await hello(gate.access.workspaceId, clientId, (await readJson(request)) ?? {});
      return mac === null ? json({ error: "That allowlist is not one." }, 400) : json({ mac, notice: macNotice() });
    }),

    GET("/bot/v1/hands/mac/poll", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const clientId = gate.access.token?.clientId;
      if (clientId === undefined) return json({ error: "A Mac signs in with an API client's token." }, 403);
      const { pollWait } = await import("../lib/mac/hands");
      // `?wait=15` holds the poll open until there is work (a newer companion asks; an older one gets an answer at once).
      const wait = Number(new URL(request.url).searchParams.get("wait") ?? 0);
      const calls = await pollWait(gate.access.workspaceId, clientId, Number.isFinite(wait) ? wait * 1000 : 0, request.signal);
      return json({ calls: calls.map(({ id, tool, args, change, deadline }) => ({ id, tool, args, change, deadline })), held: true });
    }),

    POST("/bot/v1/hands/mac/calls/:callId/result", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const clientId = gate.access.token?.clientId;
      if (clientId === undefined) return json({ error: "A Mac signs in with an API client's token." }, 403);
      const { postResult } = await import("../lib/mac/hands");
      const call = await postResult(gate.access.workspaceId, clientId, params.callId ?? "", (await readJson(request)) ?? {});
      return call === null ? json({ error: "no such call" }, 404) : json({ state: call.state });
    }),

    /** The workspace's paired Macs, for the console: online or not, and what each allows. */
    GET("/bot/v1/hands/macs", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const { isOnline, macNotice, pairedMacs } = await import("../lib/mac/hands");
      return json({ macs: (await pairedMacs(gate.access.workspaceId)).map((mac) => ({ ...mac, online: isOnline(mac) })), notice: macNotice() });
    }),

    /** A new signing key; tokens signed with the old one keep working until they expire. */
    POST("/bot/v1/auth/keys/rotate", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      if (!gate.access.owner) return json({ error: "Only the owner rotates signing keys." }, 403);
      const { rotateSigningKeys } = await import("../lib/signing-keys");
      return json(await rotateSigningKeys());
    }),

    /** A client's id and secret for a token that lasts minutes. Floods are refused in memory, before any store read. */
    POST("/bot/v1/auth/token", async (request) => {
      const { callerAddress } = await import("../lib/rate-limit");
      const body = await readJson(request);
      const clientId = typeof body?.client_id === "string" ? body.client_id : "";
      if (!tokenByAddress(callerAddress(request)) || !tokenByClient(clientId)) return json({ error: "too many requests" }, 429);
      const { verifyClient } = await import("../lib/service-auth");
      const client = await verifyClient(clientId, typeof body?.client_secret === "string" ? body.client_secret : "");
      if (client === null) return json({ error: "invalid_client" }, 401);
      const { mintToken } = await import("../lib/service-tokens");
      try {
        const scopes = typeof body?.scope === "string" ? body.scope.split(" ").filter(Boolean) : undefined;
        const minted = await mintToken(client, { scopes, ttlS: typeof body?.expires_in === "number" ? body.expires_in : undefined });
        return json({ access_token: minted.token, token_type: "Bearer", expires_in: minted.expiresIn, scope: minted.scopes.join(" ") });
      } catch (error) {
        return json({ error: "invalid_scope", message: error instanceof Error ? error.message : String(error) }, 400);
      }
    }),

    GET("/bot/v1/version", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const report = await versionReport();
      // Whether "Update now" can run the update from here: a copy, its owner, and a GitHub token in Settings.
      const token = (await effectiveEnv()).BOT_UPDATE_TOKEN?.trim();
      return json({ ...report, canUpdate: report.runsItself && gate.access.owner && Boolean(token) });
    }),

    /** An email, or a connector call, a Claude Code or Codex Bot asked a person for (see lib/engines/proposals.ts), for its card. */
    GET("/bot/v1/proposals/:actionId", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const { getProposal } = await import("../lib/engines/proposals");
      const proposal = await getProposal(gate.access.workspaceId, params.actionId ?? "");
      if (proposal === null) return json({ error: "No such request." }, 404);
      const base = { actionId: proposal.actionId, jobId: proposal.jobId, botId: proposal.botId, at: proposal.at, decided: proposal.decided };
      return json({
        proposal:
          proposal.kind === "connector"
            ? { ...base, kind: "connector", call: { label: proposal.payload.label, tool: proposal.payload.tool, arguments: proposal.payload.arguments }, result: proposal.result ?? null }
            : { ...base, kind: "email", email: proposal.payload },
      });
    }),

    /** A person's answer to such a request: { approve: true } does it exactly as proposed, once; false declines it. */
    POST("/bot/v1/proposals/:actionId", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      if (typeof body?.approve !== "boolean") return json({ error: "Send { approve: true } or { approve: false }." }, 400);
      const [{ decideProposal }, { tellHarnessSession }] = await Promise.all([import("../lib/engines/proposals"), import("../lib/engines/sessions")]);
      const decision = await decideProposal({
        workspaceId: gate.access.workspaceId,
        actionId: params.actionId ?? "",
        by: gate.access.user,
        approve: body.approve,
        settings: await effectiveEnv(),
        signal: request.signal,
        tell: tellHarnessSession,
      });
      return decision.ok ? json(decision) : json({ error: decision.error }, decision.status);
    }),

    /**
     * Telegram (see lib/telegram.ts): whether a bot is connected, its pairing
     * link, and the chat it talks to. Owner only: the bot speaks for HQ.
     */
    GET("/bot/v1/telegram", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      if (!gate.access.owner) return json({ error: "Only this deployment's owner can set up Telegram." }, 403);
      const link = await readTelegramLink();
      return json(link === null ? { connected: false } : statusOf(link));
    }),

    /** Connects a bot from its @BotFather token: a webhook on a public address, polling anywhere else. */
    POST("/bot/v1/telegram", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      if (!gate.access.owner) return json({ error: "Only this deployment's owner can set up Telegram." }, 403);
      await noteOrigin(request);
      const body = await readJson(request);
      if (typeof body?.token !== "string") return json({ error: "Paste the token @BotFather gave you." }, 400);
      try {
        const status = await connectTelegram({ workspaceId: gate.access.workspaceId, token: body.token, by: gate.access.user, ...(await connectOptions()) });
        if (status.mode === "polling") ensureTelegramPolling();
        await record({ workspaceId: gate.access.workspaceId, kind: "bot.updated", botId: null, text: `${gate.access.user} connected Telegram (@${status.username}).` }).catch(() => undefined);
        return json(status);
      } catch (error) {
        return json({ error: error instanceof TelegramError ? error.message : "Telegram could not be set up." }, 400);
      }
    }),

    /** Lets another chat pair: the paired one is let go. */
    POST("/bot/v1/telegram/pair", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      if (!gate.access.owner) return json({ error: "Only this deployment's owner can set up Telegram." }, 403);
      const status = await repairTelegram();
      return status === null ? json({ error: "No Telegram bot is connected." }, 404) : json(status);
    }),

    /** Sends the paired chat a hello, to show it works. */
    POST("/bot/v1/telegram/test", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      if (!gate.access.owner) return json({ error: "Only this deployment's owner can set up Telegram." }, 403);
      const sent = await sendToPairedChat("Hello from HQ. Messages here reach your chief of staff.");
      return sent ? json({ ok: true }) : json({ error: "Nothing was sent: pair a chat first, or check the server's log." }, 400);
    }),

    DELETE("/bot/v1/telegram", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      if (!gate.access.owner) return json({ error: "Only this deployment's owner can set up Telegram." }, 403);
      await disconnectTelegram();
      await record({ workspaceId: gate.access.workspaceId, kind: "bot.updated", botId: null, text: `${gate.access.user} disconnected Telegram.` }).catch(() => undefined);
      return json({ connected: false });
    }),

    /** Push notifications on this person's devices (see lib/push.ts): the key a browser subscribes with, and the devices on. */
    GET("/bot/v1/push", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const [{ publicKey }, devices, prefs] = await Promise.all([vapidKeys(), subscriptions(gate.access.workspaceId, gate.access.user), readPrefs(gate.access.workspaceId, gate.access.user)]);
      return json({ publicKey, devices: devices.map(({ id, device, at }) => ({ id, device, at })), prefs });
    }),

    /** What reaches this person's devices: the kinds, quiet hours, and "only when I'm away" (see lib/push-prefs.ts). */
    PUT("/bot/v1/push/prefs", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      if (body === null) return json({ error: "Send the preferences to change." }, 400);
      return json({ prefs: await savePrefs(gate.access.workspaceId, gate.access.user, body) });
    }),

    /** Turns notifications on for the device that sends its browser's subscription. */
    POST("/bot/v1/push/devices", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      if (!isBrowserSubscription(body?.subscription)) return json({ error: "Send { subscription } as the browser gives it." }, 400);
      const saved = await subscribe({ workspaceId: gate.access.workspaceId, person: gate.access.user, subscription: body.subscription, device: deviceName(request.headers.get("user-agent")) });
      return json({ id: saved.id, device: saved.device });
    }),

    /** Turns notifications off for one of this person's devices. */
    DELETE("/bot/v1/push/devices/:id", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      return (await unsubscribe(gate.access.workspaceId, gate.access.user, params.id ?? "")) ? json({ ok: true }) : json({ error: "No such device." }, 404);
    }),

    /** Sends a test notification to this person's devices. */
    POST("/bot/v1/push/test", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const result = await sendPush(
        gate.access.workspaceId,
        { title: "EVE Bot", body: "Notifications work on this device. A Bot will reach you here when it needs you.", url: "/bot", tag: "test", test: true },
        { person: gate.access.user },
      );
      return json(result);
    }),

    /** "Update now": brings this copy's workflows up to the newest release and runs its sync (see lib/updater.ts). Owner only. */
    POST("/bot/v1/update", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const ready = await updateReady(gate.access.owner);
      if (!ready.ok) return json({ error: ready.error }, ready.status);
      const report = await versionReport();
      try {
        return json(await startUpdate(ready.token, ready.repo, report.latest));
      } catch (error) {
        if (error instanceof UpdateError) return json({ error: error.message }, error.status === 401 || error.status === 403 || error.status === 404 ? 409 : 502);
        throw error;
      }
    }),

    /** How the update started from here is going: the latest run of the copy's sync workflow. Owner only. */
    GET("/bot/v1/update", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const ready = await updateReady(gate.access.owner);
      if (!ready.ok) return json({ error: ready.error }, ready.status);
      try {
        return json({ run: await latestRun(ready.token, ready.repo), version: (await versionReport()).version });
      } catch (error) {
        if (error instanceof UpdateError) return json({ error: error.message }, 409);
        throw error;
      }
    }),

    /** What the console calls the person in this workspace, when nothing signs them in by name. */
    PATCH("/bot/v1/profile", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      if (gate.access.profile.source === "vercel" || gate.access.profile.source === "header") {
        return json({ error: "Your name comes from your sign-in here." }, 409);
      }
      const body = await readJson(request);
      const name = await setStoredName(gate.access.workspaceId, typeof body?.name === "string" ? body.name : "");
      return json({ profile: name === null ? { name: "operator", avatarUrl: null, source: "none" } : { name, avatarUrl: null, source: "workspace" } });
    }),

    /**
     * Everything the team remembers: the workspace's three slots, with where
     * each memory came from, and each Bot's playbook. Whose memory it is comes
     * from the session, never the path.
     */
    GET("/bot/v1/memory", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const [slots, bots] = await Promise.all([
        Promise.all(
          MEMORY_SLOTS.map(async (slot) => ({
            slot,
            label: MEMORY_SLOT_COPY[slot].label,
            detail: MEMORY_SLOT_COPY[slot].detail,
            maxEntries: MEMORY_SLOT_COPY[slot].maxEntries,
            entries: await readEntries(gate.access.workspaceId, slot),
            fieldDefinitions: MEMORY_FIELDS[slot],
            fields: await readFields(gate.access.workspaceId, slot),
          })),
        ),
        listBots(gate.access.workspaceId),
      ]);
      return json({
        slots,
        playbooks: bots.map((bot) => ({ botId: bot.id, name: bot.name, emoji: bot.emoji, playbook: bot.playbook })),
      });
    }),

    /** Remembers one thing by hand, as the person. */
    POST("/bot/v1/memory/:slot", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const slot = params.slot ?? "";
      if (!isMemorySlot(slot)) return json({ error: "no such memory" }, 404);
      const body = await readJson(request);
      const kind = isMemoryKind(body?.kind) ? body.kind : slot === "craft" ? "lesson" : "fact";
      const outcome = await remember(
        gate.access.workspaceId,
        slot,
        [{ text: typeof body?.text === "string" ? body.text : "", kind }],
        { who: "you", name: gate.access.profile.name },
        { pinned: body?.pinned === true },
      );
      const entry = outcome.added[0];
      if (entry !== undefined) return json({ saved: true, entry }, 201);
      if (outcome.duplicates > 0) return json({ error: "Already remembered." }, 409);
      if (outcome.refused > 0) return json({ error: "This memory is full. Forget something first." }, 409);
      return json({ error: "That cannot be remembered: it is empty, too long, or looks like a secret." }, 400);
    }),

    /** Sets one field of the typed core by hand; an empty value clears it. (A POST: eve treats `:slot/fields` and `:slot/:id` as one PATCH route.) */
    POST("/bot/v1/memory/:slot/fields", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const slot = params.slot ?? "";
      if (!isMemorySlot(slot)) return json({ error: "no such memory" }, 404);
      const body = await readJson(request);
      if (typeof body?.field !== "string" || typeof body?.value !== "string") return json({ error: "field and value are required" }, 400);
      const outcome = await setField(gate.access.workspaceId, slot, body.field, body.value, { who: "you", name: gate.access.profile.name });
      return outcome.ok ? json({ changed: true }) : json({ error: outcome.error }, outcome.status);
    }),

    /** Pins, unpins, or rewrites one memory. */
    PATCH("/bot/v1/memory/:slot/:id", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const slot = params.slot ?? "";
      const id = params.id ?? "";
      if (!isMemorySlot(slot) || id === "") return json({ error: "no such memory" }, 404);
      const body = await readJson(request);
      if (typeof body?.text === "string") {
        const outcome = await rewriteMemory(gate.access.workspaceId, slot, id, body.text);
        if (!outcome.ok) return json({ error: outcome.error }, outcome.status);
      }
      if (typeof body?.pinned === "boolean") {
        const outcome = await pinMemory(gate.access.workspaceId, slot, id, body.pinned);
        if (!outcome.ok) return json({ error: outcome.error }, outcome.status);
      }
      if (body?.restore === true) {
        const outcome = await restoreMemory(gate.access.workspaceId, slot, id);
        if (!outcome.ok) return json({ error: outcome.error }, outcome.status);
      }
      if (body?.revive === true) {
        const outcome = await reviveMemory(gate.access.workspaceId, slot, id);
        if (!outcome.ok) return json({ error: outcome.error }, outcome.status);
      }
      return json({ changed: true });
    }),

    /** Forgets one memory. */
    DELETE("/bot/v1/memory/:slot/:id", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const slot = params.slot ?? "";
      const id = params.id ?? "";
      if (!isMemorySlot(slot) || id === "") return json({ error: "no such memory" }, 404);
      const outcome = await forgetMemory(gate.access.workspaceId, slot, id);
      return outcome.ok ? json({ forgotten: true }) : json({ error: outcome.error }, outcome.status);
    }),

    /** The recipes this team saved: briefs that worked, for HQ to reuse. */
    /** What the workspace has spent on models: totals, by Bot, by model, by day, and by job. */
    GET("/bot/v1/usage", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      await chargeComputerRuntimeSoon();
      return json(await usageReport(gate.access.workspaceId));
    }),

    GET("/bot/v1/recipes", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      return json({ recipes: await listRecipes(gate.access.workspaceId) });
    }),

    DELETE("/bot/v1/recipes/:recipeId", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const removed = await removeRecipe(gate.access.workspaceId, params.recipeId ?? "");
      return removed ? json({ removed: true }) : json({ error: "no such recipe" }, 404);
    }),

    /** A routine, changed from the console: a new interval or clock schedule, or a new title. */
    /** One job as stored, with its journal: what the console's job card and the QA suite read. */
    GET("/bot/v1/jobs/:jobId", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const job = await getJob(gate.access.workspaceId, params.jobId ?? "");
      if (job === null) return json({ error: "not found" }, 404);
      const { lease, ...rest } = job;
      // The lease's token proves a run's identity to job_brief; it never leaves the server.
      return json({
        job: {
          ...rest,
          journal: job.journal ?? [],
          lease: lease === null ? null : { kind: lease.kind, until: lease.until, build: lease.build ?? null },
        },
      });
    }),

    /**
     * The signed-in workspace as an export file (see `lib/store/transfer.ts`),
     * for an owner with no checkout of their own: `npm run import` reads it.
     * Off unless `BOT_EXPORT=on`. Connector keys, OAuth tokens and the key
     * they are sealed with are left out unless `?secrets=1` is asked for.
     */
    GET("/bot/v1/export", async (request) => {
      if (!exportEnabled(await effectiveEnv())) return json({ error: "Exporting is off on this deployment. Its owner can turn it on in Settings, Data controls." }, 404);
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const secrets = new URL(request.url).searchParams.get("secrets") === "1";
      // The key secrets are sealed with opens the whole deployment's, so only its owner takes it.
      if (secrets && !gate.access.owner) return json({ error: "Only this deployment's owner can export secrets." }, 403);
      const out = new PassThrough();
      const chunks: Buffer[] = [];
      out.on("data", (chunk: Buffer) => chunks.push(chunk));
      const manifest = await exportTo(store(), out, { workspace: gate.access.workspaceId, secrets, version: appVersion });
      console.info(`[export] ${gate.access.user} exported workspace ${gate.access.workspaceId}${secrets ? " with secrets" : ""}: ${manifest.counts.docs} documents, ${manifest.counts.bytes} binary objects`);
      const name = `eve-bot-${gate.access.workspaceId}-${manifest.exportedAt.slice(0, 10)}.bot.gz`;
      return new Response(Readable.toWeb(Readable.from(Buffer.concat(chunks))) as ReadableStream, {
        headers: {
          "content-type": "application/gzip",
          "content-disposition": `attachment; filename="${name}"`,
          "cache-control": "no-store",
          ...SECURITY_HEADERS,
        },
      });
    }),

    /**
     * "Rewind to here": takes a job back to journal step `index`. The run that
     * held it is stopped, the job's files are restored as they were at the
     * nearest saved point, and a fresh run is dispatched, briefed with the
     * journal up to there and with what cannot be undone.
     */
    POST("/bot/v1/jobs/:jobId/rewind", async (request, { attachSession, from, params, to }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      const index = typeof body?.index === "number" ? body.index : Number.NaN;
      const { workspaceId } = gate.access;
      const done = await rewind({ workspaceId, jobId: params.jobId ?? "", index, by: gate.access.user }, async () => {
        const io = await computerControl().io();
        return io === null ? null : handsFor(io);
      });
      if (!done.ok) return json({ error: done.reason }, 422);
      const { outcome } = done;
      const interrupt = interruptVia(attachSession, `Rewound to step ${index} by ${gate.access.user}`);
      for (const sessionId of outcome.sessions) await interrupt(sessionId).catch(() => undefined);
      if (outcome.sessions.length > 0) await stopRunCommands(outcome.sessions).catch(() => null);
      const dispatched = await dispatchDue((job, message) => sendInto(from, attachSession, to)(job.workspaceId, job.room, message));
      return json({
        rewound: true,
        job: { id: outcome.job.id, title: outcome.job.title, status: outcome.job.status, steps: (outcome.job.journal ?? []).length },
        files: outcome.files,
        kept: outcome.kept,
        dispatched: dispatched.dispatched,
      });
    }),

    PATCH("/bot/v1/jobs/:jobId", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      let schedule: Schedule | null | undefined;
      if (typeof body?.dailyAt === "string") {
        const [hour = "0", minute = "0"] = body.dailyAt.split(":");
        const days = Array.isArray(body.onDays)
          ? body.onDays.filter((day): day is Day => typeof day === "string" && (DAYS as readonly string[]).includes(day))
          : [];
        const candidate: unknown = {
          hour: Number(hour),
          minute: Number(minute),
          ...(days.length === 0 ? {} : { days }),
          timezone: typeof body.timezone === "string" && body.timezone.trim() !== "" ? body.timezone.trim() : defaultTimezone(await effectiveEnv(gate.access.workspaceId)),
        };
        if (!isSchedule(candidate)) {
          return json({ error: "That is not a time and timezone I know. Use HH:MM and an IANA name such as America/New_York." }, 422);
        }
        schedule = candidate;
      } else if (body?.dailyAt === null) {
        schedule = null;
      }
      const every = body?.everyMinutes;
      const everyMinutes =
        every === null ? null : typeof every === "number" && Number.isInteger(every) && every >= 5 && every <= 525_600 ? every : undefined;
      if (every !== undefined && every !== null && everyMinutes === undefined) return json({ error: "The interval is minutes, from 5 up to a year." }, 422);
      const changed = await rescheduleJob(gate.access.workspaceId, params.jobId ?? "", {
        ...(schedule === undefined ? {} : { schedule }),
        ...(everyMinutes === undefined ? {} : { everyMinutes }),
        ...(typeof body?.title === "string" ? { title: body.title } : {}),
      });
      return changed.ok ? json({ job: changed.job }) : json({ error: changed.reason }, 422);
    }),

    /**
     * Stops a job or routine from the console; what it already delivered stays.
     * The same cancelJobRun as cancel_job, and here the bot's running session is
     * stopped too. A failed interruption still answers 200: the job is cancelled
     * and fenced, and `interruption` says the session was not stopped.
     */
    DELETE("/bot/v1/jobs/:jobId", async (request, { attachSession, params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const cancelled = await cancelJobRun(gate.access.workspaceId, params.jobId ?? "", {
        interrupt: interruptVia(attachSession, `Cancelled from the console by ${gate.access.user}`),
        stopCommands: stopRunCommands,
      });
      if (!cancelled.ok) return json({ error: cancelled.reason }, 422);
      return json({
        cancelled: true,
        job: { id: cancelled.job.id, title: cancelled.job.title },
        alreadyCancelled: cancelled.alreadyCancelled,
        interruption: cancelled.interruption,
        note: describeInterruption(cancelled),
      });
    }),

    /**
     * The watchdog, on demand: one dispatch pass over due jobs, for a server
     * that just started (`scripts/start.mjs` calls it) and for the console
     * when it opens, so a job stranded by a restart is picked up in a minute
     * rather than at the next cron. At most one pass a minute per process.
     */
    POST("/bot/v1/jobs/sweep", async (request, { attachSession, from, to }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      // npm start sweeps a minute after boot, so a laptop's Telegram bot is polled again even with the worker off.
      await connectFromEnv().catch(() => null);
      ensureTelegramPolling();
      if (Date.now() - lastSweepAt < SWEEP_EVERY_MS) return json({ swept: false, reason: "swept recently" });
      lastSweepAt = Date.now();
      const outcome = await dispatchDue((job, message) => sendInto(from, attachSession, to)(job.workspaceId, job.room, message));
      if (outcome.due > 0) console.log(`[bot] sweep: ${outcome.due} due, ${outcome.dispatched} dispatched, ${outcome.stranded} stranded, ${outcome.ms}ms`);
      return json({ swept: true, build: buildId(), ...outcome });
    }),

    /**
     * Faults for the QA suite (`lib/qa.ts`), only on a deployment that set
     * `BOT_QA=1`; elsewhere these paths do not exist. Each makes the store look
     * as it does after something the console cannot otherwise cause, so a
     * check can watch the recovery.
     */
    POST("/bot/v1/qa/jobs/:jobId/crash", async (request, { attachSession, params }) => {
      if (!qaEnabled()) return json({ error: "not found" }, 404);
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const crashed = await crashRun(gate.access.workspaceId, params.jobId ?? "");
      if (!crashed.ok) return json({ error: crashed.reason }, 422);
      // A dead process takes its sessions and its shell commands with it.
      const interrupt = interruptVia(attachSession, "QA: the process running this job died");
      const problems: string[] = [];
      for (const sessionId of crashed.sessions) {
        await interrupt(sessionId).catch((error: unknown) => {
          problems.push(`${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      const commandsStopped = crashed.sessions.length === 0 ? null : await stopRunCommands(crashed.sessions).catch(() => null);
      return json({
        crashed: true,
        job: { id: crashed.job.id, title: crashed.job.title, status: crashed.job.status },
        token: crashed.token,
        sessions: crashed.sessions,
        interruption: crashed.sessions.length === 0 ? "no-session" : problems.length === 0 ? "interrupted" : "failed",
        ...(problems.length === 0 ? {} : { interruptError: problems.join("; ") }),
        commandsStopped,
      });
    }),

    POST("/bot/v1/qa/build/bump", async (request) => {
      if (!qaEnabled()) return json({ error: "not found" }, 404);
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const previous = buildId();
      overrideBuildId(`qa-${Date.now().toString(36)}`);
      lastSweepAt = 0;
      // `local` says whether a lease from another build counts as lost here (see world.ts); on Vercel it never does.
      return json({ bumped: true, from: previous, to: buildId(), local: worldIsLocal() });
    }),

    POST("/bot/v1/qa/computer/replace", async (request) => {
      if (!qaEnabled()) return json({ error: "not found" }, 404);
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      let io: Awaited<ReturnType<ReturnType<typeof computerControl>["io"]>>;
      try {
        io = await computerControl().io();
      } catch (error) {
        return json({ replaced: false, error: error instanceof Error ? error.message : String(error) }, 503);
      }
      if (io === null) return json({ replaced: false, error: "The computer does not exist yet; it starts with the first job." }, 409);
      await forgetGeneration(io);
      await record({
        workspaceId: gate.access.workspaceId,
        kind: "computer.failed",
        text: "QA: the computer's generation marker was removed; the next job treats it as a replacement machine and restores the backup.",
      });
      return json({ replaced: true });
    }),

    /** The team's connectors: services every Bot can use. Keys never come back out. */
    GET("/bot/v1/connectors", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      // Vercel Connect is for a Vercel deployment; anywhere else connectors sign in through the app's own OAuth.
      const connectAvailable = process.env.VERCEL === "1";
      return json({ connectors: (await listConnectors(gate.access.workspaceId)).map(publicConnector), catalog: CATALOG, connectAvailable });
    }),

    /** Connects a connector, from the catalog by id or a custom MCP server: it must answer with its tools before it is saved. */
    POST("/bot/v1/connectors", async (request) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      const keyInput = typeof body?.key === "object" && body.key !== null ? (body.key as Record<string, unknown>) : {};
      const added = await addConnector(gate.access.workspaceId, gate.access.user, {
        ...(typeof body?.catalog === "string" ? { catalog: body.catalog } : {}),
        ...(typeof body?.label === "string" ? { label: body.label } : {}),
        ...(typeof body?.url === "string" ? { url: body.url } : {}),
        ...(typeof body?.description === "string" ? { description: body.description } : {}),
        key: {
          ...(keyInput.kind === "bearer" || keyInput.kind === "header" || keyInput.kind === "none" || keyInput.kind === "oauth" ? { kind: keyInput.kind } : {}),
          ...(typeof keyInput.header === "string" ? { header: keyInput.header } : {}),
          ...(typeof keyInput.secret === "string" ? { secret: keyInput.secret } : {}),
        },
        ...(body?.gate === "none" || body?.gate === "writes" || body?.gate === "all" ? { gate: body.gate } : {}),
        ...(typeof body?.connect === "string" ? { connect: body.connect } : {}),
      });
      if (!added.ok) return json({ error: added.error }, 422);
      return json({ connector: publicConnector(added.connector), needsConnect: needsConnect(added.connector) }, 201);
    }),

    /** Starts signing in to a connector through the server's own OAuth; answers with the consent URL to open. */
    POST("/bot/v1/connectors/:connectorId/oauth/start", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const started = await startOAuth(gate.access.workspaceId, params.connectorId ?? "", publicOrigin(request));
      return started.ok ? json({ url: started.url }) : json({ error: started.error }, started.error === "no such connector" ? 404 : 422);
    }),

    /** Forgets a connector's sign-in, keeping the connector. */
    POST("/bot/v1/connectors/:connectorId/oauth/disconnect", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const done = await disconnectOAuth(gate.access.workspaceId, params.connectorId ?? "");
      return done ? json({ disconnected: true }) : json({ error: "no such connector" }, 404);
    }),

    /**
     * Where the server sends the browser back after consent. The state names
     * the pending sign-in, and with it the workspace and connector; the
     * browser then lands on that connector's page, connected or with the
     * reason it is not.
     */
    GET(OAUTH_CALLBACK_PATH, async (request) => {
      const url = new URL(request.url);
      const state = url.searchParams.get("state");
      if (state === null) return json({ error: "state is required" }, 400);
      const completed = await completeOAuth(state, url.searchParams.get("code"), url.searchParams.get("error_description") ?? url.searchParams.get("error"));
      if (completed === null) return json({ error: "This sign-in is not pending; start it again from the console." }, 404);
      return new Response(null, { status: 303, headers: { location: `/bot#connectors/${encodeURIComponent(completed.connectorId)}`, "cache-control": "no-store" } });
    }),

    PATCH("/bot/v1/connectors/:connectorId", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      const updated = await updateConnector(gate.access.workspaceId, params.connectorId ?? "", {
        ...(typeof body?.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(body?.gate === "none" || body?.gate === "writes" || body?.gate === "all" ? { gate: body.gate } : {}),
        ...(typeof body?.description === "string" ? { description: body.description } : {}),
        ...(policyPatch(body?.policy) === null ? {} : { policy: policyPatch(body?.policy) as Record<string, "read" | "write"> }),
        ...(toolsPatch(body?.tools) === null ? {} : { tools: toolsPatch(body?.tools) as Record<string, boolean> }),
      });
      return updated === null ? json({ error: "no such connector" }, 404) : json({ connector: publicConnector(updated) });
    }),

    /**
     * Confirms guessed reads in bulk, so HQ may use them: `{ tools: [...] }`
     * for a selection, or no `tools` for every tool the Connectors page shows
     * as "reads?". The same people who may PATCH the policy may do this; only
     * guessed reads move, everything else comes back as `skipped`.
     */
    POST("/bot/v1/connectors/:connectorId/reviewed-reads", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      let tools: string[] | undefined;
      if (body?.tools !== undefined) {
        if (!Array.isArray(body.tools) || body.tools.length > POLICY_TOOLS || !body.tools.every((tool) => typeof tool === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(tool))) {
          return json({ error: "tools must be a list of tool names" }, 400);
        }
        tools = body.tools as string[];
      }
      const done = await confirmGuessedReads(gate.access.workspaceId, params.connectorId ?? "", tools);
      return done === null
        ? json({ error: "no such connector" }, 404)
        : json({ connector: publicConnector(done.connector), confirmed: done.confirmed, skipped: done.skipped });
    }),

    /** Swaps the connector's key, once the server has accepted the new one. */
    POST("/bot/v1/connectors/:connectorId/key", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const body = await readJson(request);
      const replaced = await replaceKey(gate.access.workspaceId, params.connectorId ?? "", {
        ...(body?.kind === "bearer" || body?.kind === "header" || body?.kind === "none" ? { kind: body.kind } : {}),
        ...(typeof body?.header === "string" ? { header: body.header } : {}),
        secret: typeof body?.secret === "string" ? body.secret : "",
      });
      return replaced.ok ? json({ connector: publicConnector(replaced.connector) }) : json({ error: replaced.error }, replaced.error === "no such connector" ? 404 : 422);
    }),

    DELETE("/bot/v1/connectors/:connectorId", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const removed = await removeConnector(gate.access.workspaceId, params.connectorId ?? "");
      return removed ? json({ removed: true }) : json({ error: "no such connector" }, 404);
    }),

    /** Reaches the server again with its stored key, to show whether it still works. */
    POST("/bot/v1/connectors/:connectorId/check", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const connector = await getConnector(gate.access.workspaceId, params.connectorId ?? "");
      if (connector === null) return json({ error: "no such connector" }, 404);
      const checked = await recheckConnector(connector);
      return checked === null ? json({ error: "no such connector" }, 404) : json({ connector: publicConnector(checked) });
    }),

    GET("/bot/v1/bots/:botId/screen", async (request, { params }) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.poster(gate.access, params.botId) : denied(gate);
    }),

    /** Watch a Bot's browser live. */
    POST("/bot/v1/bots/:botId/computer/browser", async (request, { params }) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.openBrowser(request, gate.access, params.botId) : denied(gate);
    }),

    /** Take control of a Bot's browser, for example to sign in. */
    POST("/bot/v1/bots/:botId/computer/control", async (request, { params }) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.takeControl(request, gate.access, params.botId) : denied(gate);
    }),

    POST("/bot/v1/bots/:botId/computer/control/heartbeat", async (request, { params }) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.renewControl(gate.access, params.botId) : denied(gate);
    }),
    POST("/bot/v1/bots/:botId/computer/viewing", async (request, { params }) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.keepWatching(gate.access, params.botId) : denied(gate);
    }),

    POST("/bot/v1/bots/:botId/computer/release", async (request, { params }) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.releaseControl(gate.access, params.botId, { handBack: false }) : denied(gate);
    }),

    /** Release control and share the sign-ins made meanwhile with the other browsers. */
    POST("/bot/v1/bots/:botId/computer/handback", async (request, { params }) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.releaseControl(gate.access, params.botId, { handBack: true, request }) : denied(gate);
    }),

    GET("/bot/v1/bots/:botId/computer/frame", async (request, { params }) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.frame(gate.access, params.botId) : denied(gate);
    }),

    POST("/bot/v1/bots/:botId/computer/input", async (request, { params }) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.input(request, gate.access, params.botId) : denied(gate);
    }),

    GET("/bot/v1/computer/files", async (request) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.listFiles(request) : denied(gate);
    }),

    GET("/bot/v1/computer/files/content", async (request) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.fileContent(request) : denied(gate);
    }),

    POST("/bot/v1/computer/files", async (request) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.uploadFile(request, gate.access) : denied(gate);
    }),

    DELETE("/bot/v1/computer/files", async (request) => {
      const gate = await authenticate(request);
      return gate.ok ? computer.deleteFile(request, gate.access) : denied(gate);
    }),

    /**
     * Downloads a saved artifact. Bots save things they found on the web, so
     * nothing but plain images renders inline, and even those are sandboxed.
     */
    GET("/bot/v1/artifacts/:artifactId", async (request, { params }) => {
      const gate = await authenticate(request);
      if (!gate.ok) return denied(gate);
      const artifactId = params.artifactId;
      if (artifactId === undefined || !/^art_[a-z0-9]+$/.test(artifactId)) {
        return json({ error: "invalid artifact" }, 400);
      }
      const [key] = await store().list(`artifacts/${gate.access.workspaceId}/${artifactId}-`);
      const stored = key === undefined ? null : await readArtifact(key);
      if (stored === null) return json({ error: "not found" }, 404);

      const { meta } = stored;
      const body = await artifactBytes(stored);
      if (body === null) return json({ error: "not found" }, 404);
      // A browser recording plays in the page; it is a video the app made, not something from the web.
      const inline = /^image\/(png|jpeg|gif|webp)$/.test(meta.mediaType) || meta.mediaType === "video/webm";
      return new Response(Buffer.from(body), {
        headers: {
          "content-type": inline ? meta.mediaType : "application/octet-stream",
          "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
          "content-security-policy": "sandbox",
          "cache-control": "private, max-age=300",
          ...SECURITY_HEADERS,
        },
      });
    }),
  ],

  /** Schedule hand-offs land here. The workspace and room are the address. */
  async receive(input, { from }) {
    return from(await addressOf(input.target.workspaceId, input.target.room)).send(input.message, {
      auth: input.auth,
    });
  },
});
