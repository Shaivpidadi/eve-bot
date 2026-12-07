/**
 * Where conversations live. HQ's desk is one room and every bot has its own, so
 * messaging a bot resumes that bot's thread the next day instead of a new chat.
 */
export const HQ_ROOM = "desk";

/**
 * HQ in the paired Telegram chat (see `channels/telegram.ts`). Work started
 * there is recorded with this room, so what comes of it later (a due job, a
 * routine's report, a teammate's answer) is delivered back to the chat; with
 * no chat paired it goes to HQ's desk instead. The console never opens it.
 */
export const TELEGRAM_ROOM = "telegram";
/** The charm's room (docs/plan/charm.md): turns there are spoken, and get the charm's instructions. */
export const CHARM_ROOM = "charm";

const BOT_ROOM_PREFIX = "bot-";
const ROOM_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export const roomForBot = (botId: string): string => `${BOT_ROOM_PREFIX}${botId}`;

export function botIdForRoom(room: string): string | null {
  return room.startsWith(BOT_ROOM_PREFIX) ? room.slice(BOT_ROOM_PREFIX.length) : null;
}

export const isRoomName = (value: string): boolean => ROOM_NAME.test(value);

/**
 * Rooms are addressed per workspace. Without the prefix, every workspace's
 * `desk` would resolve to one shared durable session.
 *
 * A room's generation counts how many times it was started over. Each bump
 * gives the room a new address, so the next message opens a fresh session and
 * the old one is simply left behind; generation 0 keeps the address rooms have
 * always had. Starting over no longer depends on the old session cooperating.
 */
export const roomAddress = (workspaceId: string, room: string, generation = 0): string =>
  generation > 0 ? `${workspaceId}:${room}#${generation}` : `${workspaceId}:${room}`;

/** The dispatcher's wake-up line, written by `schedules/tick.ts`. */
export const DUE_JOB_MESSAGE = /^Job (job_[a-z0-9]+) is due: "(.*)"\./;

/** How a routine's run opens the report it posts after each cycle (see `run_job`). */
export const ROUTINE_REPORT_PREFIX = "Routine report:";

/** How the runtime opens a follow-up to a reply that said an action was starting but started nothing. */
export const FOLLOW_THROUGH_PREFIX = "Follow-through:";

export const followThroughMessage = (reply: string): string =>
  `${FOLLOW_THROUGH_PREFIX} your last reply on the charm was "${reply.trim().slice(0, 400)}", but no tool ran in that turn, so nothing started. Do it now, as you said, or say plainly that you cannot. The person is not watching: they hear the result later.`;

/** Messages the runtime wrote into a room rather than a person. */
export function isSystemMessage(text: string): boolean {
  return (
    DUE_JOB_MESSAGE.test(text) ||
    text.startsWith(ROUTINE_REPORT_PREFIX) ||
    text.startsWith(FOLLOW_THROUGH_PREFIX) ||
    text.startsWith("Write the daily standup") ||
    /^Teammate message from .+? \[mail_[a-z0-9]+\]:\n/.test(text) ||
    // eve's background-task notifications: completed, failed, update, authorization.
    /^Background task \S+ /.test(text)
  );
}

/** Auth attributes a turn in this room carries; tools read them, never model input. */
export function roomAttributes(workspaceId: string, room: string): Record<string, string> {
  if (room === TELEGRAM_ROOM) return { workspaceId, room, channel: "telegram" };
  if (room === CHARM_ROOM) return { workspaceId, room, channel: "charm" };
  const botId = botIdForRoom(room);
  return botId === null ? { workspaceId, room } : { workspaceId, room, botId };
}
