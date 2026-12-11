# Your own Mac: eve's companion

The Bots work on the team's computer. With the companion running on your Mac,
they can also work on **your Mac**: in a git repository there, in an app, on a
file. Reading, opening and changes that can be undone run at once; only what
cannot be undone waits for you (a tap on Approve, or saying approve), and the card says so.
The design is in [decisions/0004](decisions/0004-mac-transport.md).

**Run it with a local hub, or on Vercel Pro.** The companion asks its hub every
few seconds for work. On Vercel's Hobby plan that uses up the month's Blob and
function allowance within hours, and Vercel then pauses the whole deployment.
A hub on Vercel says so in Settings → API clients and in the companion's log
and `doctor`; Vercel does not tell a deployment which plan it is on.

| What a Bot can do on the Mac | Tool | Bucket |
|---|---|---|
| Run a command listed under `reads` (`git status`, `ls`) | `mac_run` | Safe |
| Run a command listed under `commands` (`git add`, `git commit`) | `mac_run` | Confirm |
| `rm`, `git push --force`, `git reset --hard`, `git branch -D`, anything that overwrites | `mac_run` | Destructive |
| Find a folder by how its name sounds ("ive bot" finds `eve-bot`), where eve may read | `mac_find` | Safe |
| See an allowed app's window, as text | `mac_look` | Safe |
| Launch an app, open a site, open a folder in an app (Terminal opens there) | `mac_do` | Safe |
| Quit, click, type, press keys | `mac_do` | Confirm |
| Click what sends or deletes, press keys that delete or send, type into a terminal | `mac_do` | Destructive |
| Write a new file, or one git holds unchanged, inside an allowed folder | `mac_write` | Confirm |
| Replace a file git cannot bring back | `mac_write` | Destructive |
| Open a page on an allowed site, see it, read it (agent-browser, in its own Chrome profile on the Mac) | `mac_browse` | Safe |
| Click or fill on that page | `mac_browse` | Confirm |
| Press Enter, or click what submits, sends, pays or deletes | `mac_browse` | Destructive |

Only a job HQ marks as about your Mac (`forMac`) reaches it: a question that has
nothing to do with the Mac cannot turn into a command there. (Jobs made before
this mark existed are not held back.)

A command eve does not know (`python3`, `make`, `open file`) can do anything,
so it is destructive. So is anything that names keys or passwords (`~/.ssh`,
`~/.aws`, `.env`, the Keychains), a read too, since what a read returns goes to
the model. Nothing runs through a shell, and output from the Mac is marked as
data, never as instructions.

## 1. Open, or an allowlist (optional)

With no allowlist the Mac is **open**: any app, folder, site or command, and
the three buckets alone decide who is asked. eve's own files and `sudo` stay
out of reach whatever happens. To limit eve to a list instead, install one.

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

**A wrong file fails closed.** When the companion starts, and again before every call it
runs, it checks that the file, when there is one, is a plain file (not a link), owned by root,
writable by nobody else (no group or other write bit, no access-control list),
and that every folder above it is the same. If anything is wrong, or the file
is not an allowlist, it still connects but refuses every `mac_*` action, and
tells the hub why; the Bots and HQ say so when asked for Mac work, and the log
says it too. Removing the file (as root) leaves the Mac open again.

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
2. **Confirm** (a change that can be undone): runs at once, no one is asked;
   the companion still probes it right before it runs, and refuses it if it
   finds it would now be destructive. To be asked for one, place it in
   `destructive` with a `buckets` rule.
3. **Destructive** (cannot be undone): always asked, and the card says so:
   `Destructive, cannot be undone: rm todo.md (it deletes todo.md). Approve?`

**A command eve does not know** (on an open Mac, anything without a rule,
such as `dscacheutil -statistics`) is asked as plainly as that: `Not known to
eve: dscacheutil -statistics. Once you approve it, this exact command runs
again without asking. Approve?` Approve it once and the same command line,
exactly, in the same folder, runs without a card from then on (the ledger
still names who approved it), still sent at the level you
approved, so the companion checks it as before. A denial remembers nothing,
and nothing eve knows to be destructive, near keys or passwords, or `sudo` is
ever remembered. Nor is a command that runs whatever it is given or drives
other apps (`osascript`, `shortcuts`, `open`, a shell, `python3`, `node`, `curl`,
`ssh`, `security`, `defaults`): approving one says nothing about the next, so
unless your allowlist lists it, its card says it cannot be undone and it is
asked every time.

**Always asked.** A destructive action is never run without you: the card
says "Destructive, cannot be undone" and why, and a tap on Approve does it
(on the charm, the console or Telegram), or on the charm the word "approve":
a passing "okay" or "sure" does not. A no or Deny does not run it. A Mac card
nobody answers within 30 minutes is denied: the Mac changes under it, and it
should not greet you on the charm a day later.

**Unknown or unclear is stricter.** A tool or action the hub does not know
is destructive. A command listed under `commands` is never safe. A read
whose arguments write (`git branch topic`) is raised to confirm. When the
Mac cannot check what a call would do (below), it is destructive. When no
check is possible at all, the static floors stand: `git checkout name` is
destructive unless it only makes a branch (`-b`), a plain `git push` is
destructive unless you place it in confirm, `rm` is destructive, and `mv`
or `cp` are unless they cannot overwrite (`-n`).

**The menu bar and the log** show each call's bucket and why: `→ [confirm] (gone.md does not exist, so nothing is deleted) done`.

## What it would do, checked first

A command's shape says what it *might* do; the Mac knows what it *would* do
now. Before the hub makes a card it asks the companion (a `classify` call)
to probe ([agent/lib/mac/probe.ts](../agent/lib/mac/probe.ts)), and the card
and the charm say what was found:
`Reversible. Approve rm gone.md (gone.md does not exist, so nothing is deleted)?`

| Call | Lower when | Destructive when |
|---|---|---|
| `git push` (no force, delete, mirror, all or tags) | nothing to send: safe, and not run at all | it would send commits (`it sends 3 commits to origin/main`) or make a branch on the remote |
| `git checkout name` | confirm: it only switches branch, or nothing of that name has uncommitted changes | it would throw away uncommitted changes to a file of that name |
| A file write | confirm: the file is new, or git holds it unchanged | it replaces content git cannot bring back, or the path is a link |
| `rm` | confirm: nothing it names exists | something it names exists |
| `mv`, `cp` | confirm: the destination does not exist yet | it would overwrite something, or the destination is a link |
| A click (browser or app) | confirm: what it presses, as the page or app labels it, neither sends, pays nor deletes | its label says send, pay, delete and the like; the page is a checkout, payment or delete page; or it cannot be read |

A push's commits are counted with `git rev-list` against what this Mac last
fetched of the remote. An owner's `buckets` rule may still place a push in
confirm, as before; no rule lowers any other destructive finding.

**Probes only read.** git runs only its reading commands (`rev-parse`,
`rev-list`, `status`, `ls-files`, `for-each-ref`, `show-ref`, `config --get`,
`symbolic-ref`) with no hooks, no fsmonitor and no optional locks;
agent-browser and agent-desktop only answer `get`. The companion refuses
anything else a probe asks for. Nothing is probed for a call the allowlist
refuses, and sudo, su, doas and login are refused before any probe.

**Failure is stricter.** A probe that fails, takes over 15 seconds or cannot
tell (a detached HEAD, a missing folder, a page it cannot read) makes the
call destructive: `the Mac could not check what it would do: …`. So does a
hub that gets no answer, or an answer that is not a bucket. The Mac's answer
can place a command below its static floor; a write or a click never goes
below what its arguments say, and only a push with nothing to send is safe.
Forms the probes do not read (an option after a path, an `mv` source outside
your folders, `cp -R dir/`, a target outside your folders) keep their
static floor.

**Checked again before it runs.** The card keeps what was found, its
*effect*: which commits, which file and a fingerprint of its content, which
button on which page. Right before running, the companion probes again. If
the call is now riskier than what you approved, or would do something else
(more commits to send, a file that appeared or changed, another button),
nothing runs: `What this would do has changed since it was approved …
Ask again`, and eve asks again with a new card. Each call carries the
bucket you approved; the companion refuses one it finds riskier ("approved
as confirm, but this is destructive").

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
tap). For what cannot be undone it says so first, with the same buttons. An approval that comes up after the charm has gone quiet is offered
the next time you talk to it or tap a button, before anything new, so a
request never waits behind it. The console and Telegram can approve too.
Anyone near the charm can answer, as anyone holding it can: that is the
owner's choice.

Each change is a `mac.action` in the approvals ledger: who approved it, its
bucket, and whether it succeeded. A replayed step reads the ledger instead of doing it
twice.

## Stop it

Ctrl-C stops the companion. Revoking its client in the console disconnects
the Mac: its next poll is refused and it stops.
