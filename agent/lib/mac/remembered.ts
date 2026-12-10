import { readDoc, updateDoc } from "../store";
import { runsAnything } from "./buckets";

/**
 * Commands eve had no rule for that the owner approved (docs/mac.md): the exact
 * command line, so the same one runs again without asking. Only ever written
 * when the owner approves such a card; a command eve knows to be destructive,
 * one near keys or passwords, sudo, and one that runs anything (osascript, a
 * shell, curl) are classified otherwise and never land here. Still sent at the bucket the owner approved, so the Mac checks it as before.
 */
const MOST = 200;
const rememberedKey = (workspaceId: string) => `mac/remembered/${workspaceId}.json`;
const lineOf = (argv: readonly string[]) => JSON.stringify(argv);

export async function rememberCommand(workspaceId: string, argv: readonly string[]): Promise<void> {
  if (argv.length === 0 || runsAnything(argv)) return;   // what runs anything is asked every time
  const line = lineOf(argv);
  await updateDoc<{ lines: string[] }>(rememberedKey(workspaceId), (current) => ({ lines: [line, ...(current?.lines ?? []).filter((kept) => kept !== line)].slice(0, MOST) }));
}

export async function isRemembered(workspaceId: string, argv: readonly string[]): Promise<boolean> {
  if (runsAnything(argv)) return false;   // even one remembered before this rule
  const kept = (await readDoc<{ lines: string[] }>(rememberedKey(workspaceId)).catch(() => null))?.value?.lines ?? [];
  return kept.includes(lineOf(argv));
}
