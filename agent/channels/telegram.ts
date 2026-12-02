import { randomBytes } from "node:crypto";

import { telegramChannel, type TelegramContext } from "eve/channels/telegram";

import { roomAttributes, TELEGRAM_ROOM } from "../lib/rooms";
import { noteAsked } from "../lib/roomstate";
import { pairTelegramChat, readTelegramLink, telegramToken } from "../lib/telegram";
import { downloadVoice, MAX_VOICE_SECONDS, voiceContext, voiceNoteOf } from "../lib/telegram-voice";

/**
 * HQ on Telegram (see `docs/plan/telegram.md`). The bot is connected from the
 * console, which keeps its token and webhook secret in the store, so both are
 * read per update and a new token needs no rebuild. Only the paired private
 * chat reaches HQ; it pairs by opening the console's link (`/start <code>`).
 * On a laptop the poller (`lib/telegram-poll.ts`) posts updates here with the
 * same secret, so both paths are one.
 */

/** Before a bot is connected nothing can match it: an empty secret would read as "none set". */
const UNSET = randomBytes(32).toString("base64url");

const STRANGER = "This is a private assistant. Its owner pairs a chat from the console: Settings → Telegram.";

const nameOf = (from: { readonly firstName?: string; readonly lastName?: string; readonly username?: string } | undefined): string =>
  [from?.firstName, from?.lastName].filter(Boolean).join(" ") || (from?.username === undefined ? "Telegram" : `@${from.username}`);

const say = (ctx: TelegramContext, text: string) => ctx.telegram.post(text).catch(() => undefined);

/**
 * The transcript of a voice note in `raw`: null when there is none, false when
 * there was one and it could not be turned into words (the person is told).
 */
async function voiceTranscript(ctx: TelegramContext, raw: unknown): Promise<string | null | false> {
  const note = voiceNoteOf(raw);
  if (note === null) return null;
  const { effectiveEnv } = await import("../lib/settings/store");
  const { speechConfig, speechFor } = await import("../lib/speech/index");
  const config = speechConfig(await effectiveEnv());
  if (config === null) return say(ctx, "Voice notes need voice turned on in the console: Settings → Voice. Type it for now?").then(() => false);
  if (note.seconds > MAX_VOICE_SECONDS) return say(ctx, "That voice note is over two minutes; send a shorter one, or type it.").then(() => false);
  try {
    const token = await telegramToken();
    if (token === null) return false;
    const { text } = await (await speechFor(config)).transcribe(await downloadVoice(token, note), note.mime);
    if (text === "") return say(ctx, "I could not make out any words in that voice note.").then(() => false);
    await say(ctx, `🎙 ${text}`);
    return text;
  } catch (error) {
    return say(ctx, `I could not transcribe that: ${error instanceof Error ? error.message : String(error)}`).then(() => false);
  }
}

export default telegramChannel({
  credentials: {
    botToken: async () => (await telegramToken()) ?? "",
    webhookSecretToken: async () => (await readTelegramLink())?.secret ?? UNSET,
  },
  uploadPolicy: { allowedMediaTypes: ["image/*", "application/pdf", "text/*"], maxBytes: 10 * 1024 * 1024 },
  async onMessage(ctx, message) {
    const link = await readTelegramLink();
    if (link === null || message.chat.type !== "private" || message.from === undefined || message.from.isBot) return null;
    const text = (message.text || message.caption).trim();
    const start = /^\/start(?:@\w+)?(?:\s+(\S+))?$/.exec(text);

    if (link.chat === null) {
      const paired = start?.[1] === undefined ? null : await pairTelegramChat(start[1], { id: message.chat.id, name: nameOf(message.from) });
      await say(ctx, paired === null ? STRANGER : `Paired. This chat now talks to HQ, your chief of staff. Ask for anything, or "what is the team doing?"`);
      return null;
    }
    if (link.chat.id !== message.chat.id) {
      await say(ctx, STRANGER);
      return null;
    }
    if (start !== null) {
      await say(ctx, `You're talking to HQ. Ask for anything, or "what is the team doing?"`);
      return null;
    }

    await ctx.telegram.startTyping();
    // A voice note: its words, as context (eve builds the turn's text from the message, empty here).
    const heard = await voiceTranscript(ctx, message.raw);
    if (heard === false) return null;
    // What the person said, so "ask Atlas to…" hands the work to Atlas (see `lib/routing.ts`), as in the console.
    const asked = text !== "" ? text : (heard ?? "");
    if (asked !== "") await noteAsked(link.workspaceId, TELEGRAM_ROOM, asked, new Date().toISOString()).catch(() => undefined);
    return {
      auth: {
        principalType: "user",
        principalId: `telegram:${message.from.id}`,
        authenticator: "telegram",
        attributes: { ...roomAttributes(link.workspaceId, TELEGRAM_ROOM), name: nameOf(message.from) },
      },
      title: "Telegram",
      ...(heard ? { context: [voiceContext(heard)] } : {}),
    };
  },
});
