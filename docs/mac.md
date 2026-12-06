# Your own Mac: eve's companion

The Bots work on the team's computer. With the companion running on your Mac,
they can also work on **your Mac**: in a git repository there, in an app, on a
file. They only do what its allowlist names, and every change waits for your
approval: one tap for what can be undone, your spoken words for what cannot.
The design is in [decisions/0004](decisions/0004-mac-transport.md).

| What a Bot can do on the Mac | Tool | Bucket |
|---|---|---|
| Run a command listed under `reads` (`git status`, `ls`) | `mac_run` | Safe |
| Run a command listed under `commands` (`git add`, `git commit`) | `mac_run` | Confirm |
| `rm`, `git push --force`, `git reset --hard`, `git branch -D`, anything that overwrites | `mac_run` | Destructive |
| See an allowed app's window, as text | `mac_look` | Safe |
| Launch, quit, click, type, press keys, open an allowed site | `mac_do` | Confirm |
| Click what sends or deletes, press keys that delete or send, type into a terminal | `mac_do` | Destructive |
| Write a new file, or one git holds unchanged, inside an allowed folder | `mac_write` | Confirm |
| Replace a file git cannot bring back | `mac_write` | Destructive |
| Open a page on an allowed site, see it, read it (agent-browser, in its own Chrome profile on the Mac) | `mac_browse` | Safe |
| Click or fill on that page | `mac_browse` | Confirm |
| Press Enter, or click what submits, sends, pays or deletes | `mac_browse` | Destructive |

Anything outside the allowlist is refused before anyone is asked. Nothing
runs through a shell, and output from the Mac is marked as data, never as
instructions.

## 1. The allowlist

The companion reads it from one place only,
`/Library/Application Support/eve-bot/allowlist.json`, and that file must
belong to root, so neither the account the companion runs as nor a Bot acting
through it can widen its own permissions. There is no other copy and no
fallback. Write it, review it, then install it:

```json
{
  "apps": ["Calculator", "Notes"],
  "hosts": ["github.com"],
  "commands": [["git", "add"], ["git", "commit"], ["git", "checkout", "-b"], ["git", "switch"]],
  "reads": [["git", "status"], ["git", "log"], ["git", "diff"], ["git", "branch"], ["git", "show"], ["ls"]],
  "writeFolders": ["/Users/you/Code/notes"],
  "readFolders": ["/Users/you/Code"]
}
```

```sh
sudo scripts/install-allowlist.sh path/to/allowlist.json
```

The script copies the file in as `root:wheel`, mode 644, with no access
lists (the folder `root:wheel` 755), shows you exactly what it copied and asks
before putting it in place. The companion picks it up on its next poll. To
change the allowlist later, edit your copy and run the script again.

**It fails closed.** When the companion starts, and again before every call it
runs, it checks that the file is a plain file (not a link), owned by root,
writable by nobody else (no group or other write bit, no access-control list),
and that every folder above it is the same. If anything is wrong, or the file
is missing or not an allowlist, it still connects but refuses every `mac_*`
action, and tells the hub why. The Bots and HQ then say why when asked for
Mac work, on the charm as anywhere else, for example "There is no allowlist
at /Library/Application Support/eve-bot/allowlist.json. Until the Mac's owner
installs a reviewed allowlist with `sudo scripts/install-allowlist.sh <file>`,
the companion refuses everything." The log says it too.

- `commands` and `reads` are argv prefixes: `["git", "status"]` allows
  `git status --short`, never `git push`.
- `buckets` places allowed commands in buckets: `safe`, `confirm` or
  `destructive`. Unplaced, `reads` are safe and `commands` confirm. A rule
  matches an argv prefix (`*` is any one argument) and, with `args`, one of
  those arguments after it (`*` globs; `--opt` also matches `--opt=…`).
  When several match, the strictest wins. Built-in floors are never lowered:
  `rm`, `mv`, `cp`, a force push, a hard reset, `git clean`, `git rm`,
  deleting a branch or a tag stay destructive whatever a rule says. A rule
  places; it never allows: the command must still be in `commands` or
  `reads`.

  ```json
  "buckets": [
    { "argv": ["npm", "test"], "bucket": "safe" },
    { "argv": ["git", "push"], "bucket": "confirm" },
    { "argv": ["git", "commit"], "args": ["--amend"], "bucket": "destructive" }
  ]
  ```
- `sudo`, `su` and `doas` never run, whatever the allowlist lists.
- Changes run only inside `writeFolders`; reads also in `readFolders`.
  Folders are compared with links resolved, and case as APFS compares it.
- Options that turn an allowed command into running code or writing
  anywhere (git's `-c`, `--output`, `--upload-pack` and the like) are always
  refused.
- **eve's own files are out of reach.** No `mac_*` tool may touch
  `/Library/Application Support/eve-bot` (the allowlist),
  `~/Library/Application Support/eve-bot` (the companion's program and
  config) or its LaunchAgent, whatever the allowlist says: not by writing
  there (`mac_write`), not by typing or opening the path (`mac_do`), not by
  browsing to it (`mac_browse`), and not in a command (`mac_run`). Paths are
  checked with links resolved (a folder, or the file itself, linking there)
  and with `../`, `/System/Volumes/Data`, URL encoding, case and Unicode form
  folded away. The hub refuses such a call before anyone is asked, and the
  companion refuses it again.

The companion sends the allowlist to the hub when it starts and whenever the
file changes, so the hub refuses what it does not allow before making an
approval card. The file on the Mac is still the boundary: the companion
checks every call against it again before running it.

## Three kinds of action

Every `mac_*` call lands in one bucket, decided on the hub before any card
is made and again by the companion before it runs
([agent/lib/mac/buckets.ts](../agent/lib/mac/buckets.ts)):

1. **Safe** (reads only): runs at once, no one is asked.
2. **Confirm** (a change that can be undone): one tap on Approve, or a yes.
   The card says "Reversible".
3. **Destructive** (cannot be undone): blocked until you **say** yes and
   name the action, on the charm. The card reads
   `Destructive, cannot be undone: … Only a spoken "yes, delete todo" on the charm does it.`

**The spoken rule.** For a destructive action the words must hold a yes
(yes, confirm, approve, go ahead, do it), no "no" (no, not, don't, cancel,
stop, wait), and every word of the phrase on the card: its verb (delete may
be said as remove, erase or trash; submit as send, pay, post, buy or order)
and what it acts on (the file's name without its extension, the branch).
Spaces and punctuation do not count, so "to do" says "todo". "Yes",
"approve" or "yes, delete it" do not approve "delete todo"; "yes, delete
todo.md" does. A tap never does: the charm shows no buttons for it and
ignores Approve if one comes, and the hub rejects any approval that did not
arrive with matching spoken words, so neither the console, Telegram nor a
tap can approve it. "No" or Deny denies it, as anything does.

**Unknown or unclear is stricter.** A tool or action the hub does not know
is destructive. A command listed under `commands` is never safe. A read
whose arguments write (`git branch topic`) is raised to confirm.
`git checkout` is destructive unless it only makes a branch (`-b`), since
`git checkout name` discards a file of that name; use `git switch`. A plain
`git push` sends commits where others may take them: destructive, unless
you place it in confirm. When the Mac cannot read what a click would press,
or cannot say whether a write would replace a file, it is destructive.

**What only the Mac knows.** The hub asks the companion (a `classify` call,
which only looks) before it makes a card for a click or a write: a click is
destructive when what it presses says send, pay, buy, order, submit,
delete and the like (agent-browser's `get text`, agent-desktop's `get`); a
write is when the file exists and git does not hold it unchanged. Each call
then carries the bucket you approved, and the companion refuses one it
finds riskier ("approved as confirm, but this is destructive").

**The menu bar and the log** show each call's bucket: `✓ [confirm] git commit -m …`.

## 2. Pair and run it

In the console, make an API client that can only be a Mac (or with
`curl -X POST …/bot/v1/auth/clients -d '{"name":"My Mac","scopes":["hands:mac"]}'`),
and keep its secret for the next step. Then, on the Mac, in this repository:

```sh
echo "bsk_…" | npm run companion -- pair http://127.0.0.1:3000 default.cli_…   # the secret goes into the login Keychain
npm run companion                                                               # says hello, then polls
```

To keep it running, as a cloud computer is, install it: it starts at login,
restarts if it crashes, and logs to `~/Library/Logs/eve-bot-companion.log`.

```sh
npm run companion -- install     # npm run companion -- uninstall removes it
```

It also puts eve in the menu bar (a laptop icon, built with the Command Line
Tools' `swiftc`): whether eve can work on this Mac, is paused, or refuses
everything and why; the last things it did; Pause and Resume; the allowlist
(or the command that installs one); and the log. Approvals are not there:
they stay on the charm. Quitting the menu leaves the companion running.

It runs from a copy bundled into `~/Library/Application Support/eve-bot/`,
because macOS keeps background jobs out of `~/Desktop`, `~/Documents` and
`~/Downloads`. For the same reason, a repository in one of those folders
needs Full Disk Access for `node` (System Settings → Privacy & Security), or
can live elsewhere, such as `~/Code`.

It polls the hub (no port is opened on the Mac): quickly while there is work,
every 2 to 5 seconds otherwise. A Mac that has not polled for 20 seconds is
offline, and the Bots are told so. agent-desktop
(`brew install agent-desktop`) drives the apps and agent-browser
(`brew install agent-browser`) the web, in a Chrome profile of its own in
`~/Library/Application Support/eve-bot/chrome` (sign in there once and it
stays); a page on a site the allowlist does not name is never returned; macOS asks once for
Accessibility and Screen Recording for the terminal that runs it.

## 3. Use it

Ask HQ, in the console, on Telegram, or by voice on the charm: "On my Mac,
in the notes repo, add call mom to the to-do list and commit it." HQ hands it
to a Bot, which reads at once (`git status`, `git diff`) and asks you before
each change. **Approve on the charm**: it reads the change out, shows
"Approve?" with Approve and Deny buttons, and takes "yes" or "no" (or a
tap). For what cannot be undone it says so, shows "Say it to approve" with
the words, no buttons, and waits for you to say them ("yes, delete todo"). An approval that comes up after the charm has gone quiet is offered
the next time you talk to it or tap a button, before anything new, so a
request never waits behind it. The console and Telegram can approve too, except a destructive action, which only your
spoken words on the charm approve.
Anyone near the charm can answer, as anyone holding it can: that is the
owner's choice.

Each change is a `mac.action` in the approvals ledger: who approved it, its
bucket, and whether it succeeded. A replayed step reads the ledger instead of doing it
twice.

## Stop it

Ctrl-C stops the companion. Revoking its client in the console disconnects
the Mac: its next poll is refused and it stops.
