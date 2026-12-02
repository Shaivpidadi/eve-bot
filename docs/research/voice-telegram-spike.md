# Voice notes through eve's Telegram channel (spike V3.0, Dec 2026)

Plan: [../plan/e2e-plan.md](../plan/e2e-plan.md) §5, V3. Read against eve
0.86.0, `node_modules/eve/dist/src/public/channels/telegram/`.

## What the channel does with an incoming message

`dispatchMessage` (in `telegramChannel.js`) parses the update, calls our
`onMessage` (`agent/channels/telegram.ts`), and if it returns a result, sends
one turn: `buildTelegramTurnMessage(message, files)` as the user's message,
and `[telegram_context_block, ...result.context]` as model-visible context.
Polling (`agent/lib/telegram-poll.ts`) posts updates into the same handler,
so whatever is done in `onMessage` covers both.

## The answers

| Question | Answer |
| --- | --- |
| Does `onMessage` see a voice note? | Yes, but not as an attachment: `parseAttachments` keeps only `photo` and `document`. The raw update is on `message.raw`, so `raw.voice.file_id`, `duration`, `mime_type` (`audio/ogg`) are there. |
| Can we fetch its bytes? | Yes: `ctx.telegram.request("getFile", { file_id })` gives `file_path`; the bytes come from `https://api.telegram.org/file/bot<token>/<file_path>` with the token `telegramToken()` already unseals. `uploadPolicy` does not apply (we fetch it ourselves). |
| Can `onMessage` replace the text HQ receives? | No. Its result takes `auth`, `context`, `history` and `title`; the user message is built from `message.text \|\| message.caption`, which for a voice note is empty. A transcript can go in as a `context` entry. |
| Will an empty user message with a transcript in context start a turn? | Not knowable from the bundle alone: `buildTelegramTurnMessage` returns `""` and the channel sends it. To be tried with a test bot before V3.1 ships (plan row V-2). |
| Can the reply be sent as voice (`sendVoice`)? | Not without replacing the channel's default reply handling: replies go out through its `events` handlers. Overriding them to swap text for audio is a larger change than V3 needs. |

## What V3 becomes

1. **V3.1, transcripts in**: in `onMessage`, when `raw.voice` is present and
   voice is on, download, transcribe, show "🎙 <transcript>" back in the
   chat, and return the transcript as `context` ("The person sent a voice
   note. It says: …"). First, confirm with a test bot that the empty-text
   turn runs; if it does not, ask eve for a way to set the turn's text from
   `onMessage` (an upstream request) rather than mutating the parsed message.
2. **V3.2, voice out**: deferred. Text replies stay text until eve's channel
   offers a reply hook, or we override the reply event handler deliberately.
3. Refuse before any download: an unpaired chat, a voice note over the
   length limit (`duration`), voice off.
