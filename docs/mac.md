# Your own Mac: eve's companion

The Bots work on the team's computer. With the companion running on your Mac,
they can also work on **your Mac**: in a git repository there, in an app, on a
file. They only do what its allowlist names, and every change waits for your
approval. The design is in [decisions/0004](decisions/0004-mac-transport.md).

| What a Bot can do on the Mac | Tool | Asks you first |
|---|---|---|
| Run a command the allowlist names, in an allowed folder | `mac_run` | Only if it is not listed under `reads` |
| See an allowed app's window, as text | `mac_look` | No |
| Launch, quit, click, type, press keys, open an allowed site | `mac_do` | Yes, every time |
| Write a file inside an allowed folder | `mac_write` | Yes, every time |
| Open a page on an allowed site, see it, read it (agent-browser, in its own Chrome profile on the Mac) | `mac_browse` | No |
| Click, fill or press keys on that page | `mac_browse` | Yes, every time |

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
tap). An approval that comes up after the charm has gone quiet is offered
the next time you talk to it or tap a button, before anything new, so a
request never waits behind it. The console and Telegram can approve too.
Anyone near the charm can answer, as anyone holding it can: that is the
owner's choice.

Each change is a `mac.action` in the approvals ledger: who approved it, and
whether it succeeded. A replayed step reads the ledger instead of doing it
twice.

## Stop it

Ctrl-C stops the companion. Revoking its client in the console disconnects
the Mac: its next poll is refused and it stops.
