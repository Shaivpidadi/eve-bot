import { readDoc, updateDoc } from "../store";
import { runsAnything } from "./buckets";

/**
 * Commands eve had no rule for that the owner approved (docs/mac.md): the exact
 * command line in the folder it ran in, so the same one there runs again without
 * asking (`./build.sh` approved in one repository says nothing about another).
 * Only ever written when the owner approves such a card; a command eve knows to be
 * destructive, one near keys or passwords, sudo, and one that runs anything
 * (osascript, a shell, curl) are classified otherwise and never land here. Still
 * sent at the bucket the owner approved, so the Mac checks it as before; who
 * approved it, and when, go in the ledger each time it runs.
 */
const MOST = 200;
const rememberedKey = (workspaceId: string) => `mac/remembered/${workspaceId}.json`;
/** A line as kept. Older lines were the command alone, with no folder: they match nothing now, so each is asked once more. */
const lineOf = (argv: readonly string[], cwd: string) => JSON.stringify({ cwd, argv });

export interface Remembered {
  readonly approver: string;
  readonly at: string;
}
type Kept = { lines: string[]; who?: Record<string, Remembered> };

export async function rememberCommand(workspaceId: string, argv: readonly string[], cwd: string, approver: string): Promise<void> {
  if (argv.length === 0 || runsAnything(argv)) return;   // what runs anything is asked every time
  const line = lineOf(argv, cwd);
  await updateDoc<Kept>(rememberedKey(workspaceId), (current) => {
    const lines = [line, ...(current?.lines ?? []).filter((kept) => kept !== line)].slice(0, MOST);
    const who = Object.fromEntries(Object.entries({ ...current?.who, [line]: { approver, at: new Date().toISOString() } }).filter(([kept]) => lines.includes(kept)));
    return { lines, who };
  });
}

/** Who approved this exact command in this folder, and when; null when it was not. */
export async function remembered(workspaceId: string, argv: readonly string[], cwd: string): Promise<Remembered | null> {
  if (runsAnything(argv)) return null;   // even one remembered before this rule
  const kept = (await readDoc<Kept>(rememberedKey(workspaceId)).catch(() => null))?.value;
  const line = lineOf(argv, cwd);
  if (!(kept?.lines ?? []).includes(line)) return null;
  return kept?.who?.[line] ?? { approver: "unknown", at: "" };
}
