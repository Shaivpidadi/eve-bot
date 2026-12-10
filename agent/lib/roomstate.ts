import { readDoc, updateDoc } from "./store";

/**
 * What the roster needs to know about a room without replaying its stream: the
 * last line said, whether a turn is running, and what is waiting on a person.
 * Maintained by `hooks/audit.ts` from the durable event stream.
 */
export interface PendingInput {
  readonly requestId: string;
  readonly kind: string;
  readonly prompt: string;
  readonly at: string;
  /** A question's choices ("Approve", "Send back"), so a device that answers by voice can match them. */
  readonly options?: readonly { readonly id: string; readonly label: string }[];
}

export interface AnsweredInput {
  readonly requestId: string;
  readonly outcome: "approved" | "denied" | "answered";
  readonly optionId: string | null;
  readonly at: string;
}

export interface RoomState {
  readonly workspaceId: string;
  readonly room: string;
  preview: { text: string; from: "you" | "bot"; at: string } | null;
  /**
   * The person's latest message here, whole enough to tell who it names. Work
   * goes to whoever was asked unless this names someone else (see `routing.ts`).
   */
  asked?: { text: string; at: string } | null;
  pending: PendingInput[];
  /**
   * Requests a person answered from the console. A request raised inside
   * background work (a job's sign-off, a Bot asking to be taken over) never
   * reports its own resolution on the room's stream, so the answer is kept here.
   */
  answered?: AnsweredInput[];
  /** A turn is running in this room right now. */
  active: boolean;
  /**
   * The session that last spoke in this room. Once a session ends, the room's
   * address no longer resolves to it, and this is how its thread still reads back.
   */
  sessionId?: string | null;
  /**
   * The thread's earlier sessions, oldest first: ones the watchdog moved it off,
   * and ones eve replaced (a session made by an older eve version is ended on
   * the next message and a fresh one takes over). The thread reads them back
   * before the current one, so a change of session never empties it. Starting
   * over clears them.
   */
  sessions?: string[];
  /** How many times the room was started over; part of its session address (see `rooms.ts`). */
  generation?: number;
  /** When the room was last started over: the thread shows nothing recorded before this. */
  clearedAt?: string | null;
  /** When a message was last handed to the room's session by the console or the API. */
  sentAt?: string | null;
  /**
   * How long the session's stream was just before that message, when a turn was open: an open turn
   * records a message the moment it takes it in, so a stream no longer than this never took it.
   */
  sentLine?: number | null;
  /** When the stream was first found at `sentLine`: later messages into a stream that did not move keep this time. */
  sentLineAt?: string | null;
  /** When the room's session last started a turn. Older than `sentAt` for too long means the session is wedged. */
  turnAt?: string | null;
  /** How many times the room's session was restarted because it stopped answering. */
  restarts?: number;
  /** Times a person took the thread back to an earlier message and carried on from there, oldest first. */
  branches?: Branch[];
  /** The conversation the next session starts from after a branch; used once, by the session that takes it. */
  seed?: Seed | null;
  updatedAt: string;
}

/** A thread taken back to an earlier message. */
export interface Branch {
  /** The stream event (its `meta.id`) the thread went back to. */
  readonly eventId: string;
  /** When that message was said. */
  readonly eventAt: string;
  /** When the person branched. Messages between `eventAt` and this stay readable, on the old branch. */
  readonly at: string;
  readonly by: string;
  /** Jobs this thread started after the branch point. They keep going; the thread lists them so nothing continues unseen. */
  readonly jobs: readonly { readonly id: string; readonly title: string; readonly status: string }[];
}

export interface Seed {
  readonly messages: readonly { readonly role: string; readonly text: string }[];
  /** The session that took it, once one has. */
  readonly takenBy: string | null;
}

const MAX_BRANCHES = 20;

/**
 * How long a delivered message may wait before the thread counts as wedged.
 * A turn normally starts within a second or two; a minute leaves room for a
 * cold Vercel function and a slow store, and is still short enough that a
 * person has not given up on the reply.
 */
export const WEDGED_AFTER_MS = 45_000;

/**
 * How long a message may wait unread in an open turn. A turn takes a message in
 * between steps, and one step (a long command) can keep its stream quiet for
 * minutes; none outlives Vercel's 300 s function limit, so past this nothing will.
 */
export const OPEN_TURN_STALL_MS = 300_000;

/**
 * eve 0.58 had a failure where a session accepts a message and never starts a
 * turn: after the dev runtime reloads, or after certain task interactions
 * (eve 0.76 ends such a stranded session on the next send instead). It
 * emits nothing, so the only sign is a delivery with no turn behind it. That
 * is what this reads: the last message went in, no turn has started since,
 * and long enough has passed that one would have.
 */
export function isWedged(
  state: (Pick<RoomState, "sentAt" | "turnAt"> & { readonly active?: boolean; readonly sentLine?: number | null; readonly sentLineAt?: string | null }) | null,
  now: number = Date.now(),
  graceMs: number = WEDGED_AFTER_MS,
  /** The session's stream length now; only read while a turn is open. */
  length?: number,
): boolean {
  // A turn still open takes a new message into itself without starting one: since
  // eve 0.79 a turn stays open while a job's run works, so that is not wedged. Unless
  // the message never reached its stream: a turn paused on a sign-off whose run died
  // (the dev runtime restarted under it) stays open for good and takes nothing in.
  if (state?.active === true) {
    if (length === undefined || typeof state.sentLine !== "number" || length > state.sentLine) return false;
    const since = Date.parse(state.sentLineAt ?? state.sentAt ?? "");
    return Number.isFinite(since) && now - since >= Math.max(graceMs, OPEN_TURN_STALL_MS);
  }
  const sentAt = state?.sentAt ?? null;
  if (sentAt === null) return false;
  const sent = Date.parse(sentAt);
  if (!Number.isFinite(sent) || now - sent < graceMs) return false;
  const turnAt = state?.turnAt ?? null;
  return turnAt === null || Date.parse(turnAt) < sent;
}

const PREVIEW_CHARS = 280;
const MAX_PENDING = 20;
const MAX_ANSWERED = 50;

const key = (workspaceId: string, room: string) => `rooms/${workspaceId}/${room}.json`;

export async function getRoomState(workspaceId: string, room: string): Promise<RoomState | null> {
  return (await readDoc<RoomState>(key(workspaceId, room)))?.value ?? null;
}

async function updateRoom(
  workspaceId: string,
  room: string,
  patch: (state: RoomState) => RoomState,
): Promise<void> {
  await updateDoc<RoomState>(key(workspaceId, room), (current) => ({
    ...patch(
      current ?? { workspaceId, room, preview: null, pending: [], active: false, updatedAt: "" },
    ),
    updatedAt: new Date().toISOString(),
  }));
}

/** Which generation of the room's address is current. Zero until it is first started over. */
export async function roomGeneration(workspaceId: string, room: string): Promise<number> {
  return (await getRoomState(workspaceId, room))?.generation ?? 0;
}

/**
 * A room started over: no session, no thread to read back, nothing waiting, and
 * a new generation, so the next message opens a fresh session at a new address.
 */
export async function resetRoom(workspaceId: string, room: string): Promise<number> {
  let generation = 1;
  await updateDoc<RoomState>(key(workspaceId, room), (current) => {
    generation = (current?.generation ?? 0) + 1;
    return {
      workspaceId,
      room,
      preview: null,
      pending: [],
      answered: [],
      active: false,
      sessionId: null,
      sessions: [],
      generation,
      clearedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  });
  return generation;
}

export function notePreview(
  workspaceId: string,
  room: string,
  from: "you" | "bot",
  text: string,
  at: string,
): Promise<void> {
  const trimmed = text.replaceAll(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS);
  if (trimmed === "") return Promise.resolve();
  return updateRoom(workspaceId, room, (state) =>
    state.preview !== null && state.preview.at > at
      ? state
      : { ...state, preview: { text: trimmed, from, at } },
  );
}

const ASKED_CHARS = 4000;

export function noteAsked(workspaceId: string, room: string, text: string, at: string): Promise<void> {
  const kept = text.slice(0, ASKED_CHARS);
  return updateRoom(workspaceId, room, (state) =>
    state.asked != null && state.asked.at > at ? state : { ...state, asked: { text: kept, at } },
  );
}

export function noteActive(workspaceId: string, room: string, active: boolean): Promise<void> {
  return updateRoom(workspaceId, room, (state) => ({ ...state, active }));
}

/** A message went to the room's session; the watchdog now expects a turn. */
export function noteSent(workspaceId: string, room: string, at: string = new Date().toISOString(), line?: number | null): Promise<void> {
  // No line given (the runtime's own notes, sent every minute while a job is due): the one recorded stands.
  return updateRoom(workspaceId, room, (state) => {
    if (line === undefined) return { ...state, sentAt: at };
    const still = line !== null && state.sentLine === line;
    return { ...state, sentAt: at, sentLine: line, sentLineAt: line === null ? null : still ? (state.sentLineAt ?? at) : at };
  });
}

/** A turn started: the room is busy, and whatever was sent has been picked up. */
export function noteTurnStarted(workspaceId: string, room: string, at: string = new Date().toISOString()): Promise<void> {
  // A new turn took the message in: a stall noted for the turn before no longer applies.
  return updateRoom(workspaceId, room, (state) => ({ ...state, active: true, turnAt: at, sentLine: null, sentLineAt: null }));
}

/**
 * Moves the room to a fresh session without clearing the thread: the next
 * message opens a new session under a new generation, while what the person
 * saw stays in the console. For a session that stopped answering.
 */
export async function restartRoom(workspaceId: string, room: string): Promise<number> {
  return (await restartRoomFrom(workspaceId, room)).generation;
}

/**
 * `restartRoom`, only if the room is still at generation `from` (the one its caller found wedged):
 * when two senders find it wedged together, the second leaves the first one's restart, and its
 * message, alone.
 */
export async function restartRoomFrom(workspaceId: string, room: string, from?: number): Promise<{ generation: number; restarted: boolean }> {
  let generation = 1;
  let restarted = true;
  await updateDoc<RoomState>(key(workspaceId, room), (current) => {
    const state = current ?? { workspaceId, room, preview: null, pending: [], active: false, updatedAt: "" };
    if (from !== undefined && (state.generation ?? 0) !== from) {
      generation = state.generation ?? 0;
      restarted = false;
      return null;
    }
    generation = (state.generation ?? 0) + 1;
    return {
      ...state,
      pending: [],
      active: false,
      sessionId: null,
      sessions: withEarlier(state.sessions, state.sessionId ?? null),
      generation,
      sentAt: null,
      sentLine: null,
      sentLineAt: null,
      turnAt: null,
      restarts: (state.restarts ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
  });
  return { generation, restarted };
}

const MAX_EARLIER_SESSIONS = 20;

/** The earlier sessions with `previous` added at the end, once. */
function withEarlier(sessions: readonly string[] | undefined, previous: string | null): string[] {
  const list = (sessions ?? []).filter((id) => id !== previous);
  return previous === null ? list : [...list, previous].slice(-MAX_EARLIER_SESSIONS);
}

/**
 * The session a new one in this room took over from: the latest earlier session
 * that is not `sessionId` itself. A room only gets a new session when it is first
 * opened, restarted (which keeps the old ones), or reset (which forgets them), so
 * this is the conversation the new session should carry on. Null for a fresh room.
 */
export function predecessorIn(state: Pick<RoomState, "sessionId" | "sessions"> | null, sessionId: string): string | null {
  if (state === null) return null;
  const earlier = withEarlier(state.sessions, state.sessionId ?? null).filter((id) => id !== sessionId);
  return earlier.at(-1) ?? null;
}

/** Records a branch and the conversation the next session should start from. */
export function noteBranch(workspaceId: string, room: string, branch: Branch, messages: Seed["messages"]): Promise<void> {
  return updateRoom(workspaceId, room, (state) => ({
    ...state,
    branches: [...(state.branches ?? []), branch].slice(-MAX_BRANCHES),
    seed: { messages, takenBy: null },
  }));
}

/**
 * The branch's conversation, for the session starting now. The first session to
 * ask takes it; asking again from that same session (a retried resolver) gets it
 * again, and any later session gets nothing.
 */
export async function takeSeed(workspaceId: string, room: string, sessionId: string): Promise<Seed["messages"] | null> {
  let taken: Seed["messages"] | null = null;
  await updateRoom(workspaceId, room, (state) => {
    const seed = state.seed ?? null;
    if (seed === null || (seed.takenBy !== null && seed.takenBy !== sessionId)) return state;
    taken = seed.messages;
    return { ...state, seed: { ...seed, takenBy: sessionId } };
  });
  return taken;
}

export function noteSession(workspaceId: string, room: string, sessionId: string): Promise<void> {
  return updateRoom(workspaceId, room, (state) =>
    state.sessionId === sessionId
      ? state
      : { ...state, sessions: withEarlier(state.sessions, state.sessionId ?? null).filter((id) => id !== sessionId), sessionId },
  );
}

/** How long a Mac approval waits for a person: the Mac changes under it, and a card hours old is answered without its context. */
export const MAC_APPROVAL_TTL_MS = 30 * 60_000;
const MAC_CARD = /^(Not known to eve:|Destructive, cannot be undone:|Reversible\.)/;

/** The Mac approvals that waited past MAC_APPROVAL_TTL_MS: denied for the owner, so they stop holding up the room. */
export function staleMacApprovals(pending: readonly PendingInput[], now: number): PendingInput[] {
  return pending.filter((entry) => entry.kind === "approval" && MAC_CARD.test(entry.prompt) && now - Date.parse(entry.at) > MAC_APPROVAL_TTL_MS);
}

/** What a client is shown of the requests waiting in a room: a question's choices go with it, so the charm can answer a sign-off by voice. */
export function pendingToShow(pending: readonly PendingInput[]): { requestId: string; kind: string; prompt: string; options?: PendingInput["options"] }[] {
  return pending.map(({ requestId, kind, prompt, options }) => ({ requestId, kind, prompt, ...(options ? { options } : {}) }));
}

export function notePending(
  workspaceId: string,
  room: string,
  requests: readonly PendingInput[],
): Promise<void> {
  return updateRoom(workspaceId, room, (state) => {
    const known = new Set(state.pending.map((entry) => entry.requestId));
    const added = requests.filter((entry) => !known.has(entry.requestId));
    return { ...state, pending: [...state.pending, ...added].slice(-MAX_PENDING) };
  });
}

export function noteAnswered(
  workspaceId: string,
  room: string,
  answers: readonly { readonly requestId: string; readonly optionId?: string }[],
): Promise<void> {
  const at = new Date().toISOString();
  const added = answers.map(
    ({ requestId, optionId }): AnsweredInput => ({
      requestId,
      optionId: optionId ?? null,
      at,
      // eve's approval options are "approve" and "cancel".
      outcome:
        optionId === "approve"
          ? "approved"
          : optionId === "cancel" || optionId === "deny" || optionId === "reject"
            ? "denied"
            : "answered",
    }),
  );
  const ids = new Set(added.map((entry) => entry.requestId));
  return updateRoom(workspaceId, room, (state) => ({
    ...state,
    pending: state.pending.filter((entry) => !ids.has(entry.requestId)),
    answered: [...(state.answered ?? []).filter((entry) => !ids.has(entry.requestId)), ...added].slice(-MAX_ANSWERED),
  }));
}

export function noteResolved(
  workspaceId: string,
  room: string,
  requestIds: readonly string[],
): Promise<void> {
  const resolved = new Set(requestIds);
  return updateRoom(workspaceId, room, (state) => ({
    ...state,
    pending: state.pending.filter((entry) => !resolved.has(entry.requestId)),
  }));
}
