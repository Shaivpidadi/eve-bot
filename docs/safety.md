# Safety model

What stops a Bot from doing something nobody meant, and what does not. The
store decisions behind it are in
[decisions/0001-state-store.md](decisions/0001-state-store.md).

## Run fencing

A job is worked by one run at a time, the holder of its lease. A Bot's session
is bound to that run when it reads its brief, and every job write and every
outward action (email, connector call, browser action, `create_bot`) checks it
still is. A run whose lease lapsed and was taken over, or whose job was
cancelled, is refused, even holding an approval it was given earlier.

Every lease also names the build of the code that holds it. Outside Vercel
the Workflow state cannot resume a run across a code change, so after a
rebuild a lease from the old build is dead at once: the job is due again, a
sweep a minute after start (or the console opening) re-dispatches it, and the
thread says the server restarted. On Vercel the old deployment keeps its runs
alive, so there the clock still rules.

## Cancellation

Stop in the console (`DELETE /bot/v1/jobs/:id`) cancels the job durably and
stops its sessions immediately. Cancelling from a chat (HQ's `cancel_job`)
refuses all of the Bot's actions immediately, kills the run's shell commands,
and stops the Bot before its next model call (a context compaction included);
a run waiting on an approval card ends within a minute. Either way nothing can
mark the job done afterwards.

## Connectors

Every tool has a recorded effect, read or change. A tool nobody classified,
one the server grew since its last check, or one whose name says it can run
anything (SQL, HTTP, shell) counts as a change and needs approval under the
"before changes" gate. HQ never asks, so it only gets reads a person confirmed
(the "reads?" chips, or **Review** on the connector's page) or that the catalog
vouches for.

Every call re-reads the connector, so switching it or a tool off, re-marking a
tool, or rotating a key bites on the next call. An approval is recorded with
the permission version the person was asked under, only if the settings have
not changed since, and stops counting once any of them change. An approval
that lands after the job was cancelled or taken over, or for a tool switched
off or a connector removed since the request, is rejected: the call never
runs, and the person denies the card.

Approvals are structured answers sent through the signed-in console
(`/respond`); a plain "yes" typed into a chat is a new message, not an
approval.

## Browser

Every click, Enter, selection, checkbox and upload is classified first. It
asks when the control's words send, spend, publish, delete, confirm or save a
change ("Save", "Add member", "Apply"), when it submits a non-GET form or a
form posting to another site, on checkout and payment pages, when the element
cannot be inspected, and for every file upload. Typing, plain navigation, and
whole labels that only rearrange the page ("Apply filters", "Clear search",
"Reset zoom") on a control that submits nothing do not.

An approval is bound to the exact page address (query and fragment included)
and the element as it looked: its role, name, form target, its row and
position among same-named elements, and the field's value for an Enter. If
any of that changed, or the page renumbered the ref, it asks again.

Words and structure cannot see a button labelled "Continue" or "Done" whose
page script posts an order, so every click the gate lets through runs with a
network guard on the Bot's tab: reads (GET, HEAD, OPTIONS) go on, and anything
else the click sends (a POST, PUT, PATCH or DELETE, a JSON call, a form posted
from script) is stopped inside the browser and turns the click into an
approval request; once approved, the click is made again with nothing held
back. The new page a link opens loads freely, and beacons and well-known
analytics are dropped quietly rather than asked about. A click whose sending
cannot be watched asks first.

Some pages offer agents tools of their own (WebMCP: a shop's search, a mail
app's draft). A Bot can list and call them (`page_tools`, `page_tool`), and a
call goes through the same gate as a click. It asks when the tool's name reads
like send, pay, delete or save (`add_to_cart` reads "add"), when the page marks
the tool destructive, and on payment pages; any other call runs with the network
guard on and asks if it sends anything but a read. A page that says its tool
only reads gets no say: that is the page's claim. An approval holds for that
page and for the tool as it described itself (name, description, schema); a
page that changed its tool since gets asked about again.

Not seen: requests a page's service worker makes on its own, WebSocket
messages, a GET with side effects, and what a page sends more than a moment
after the click (`BOT_BROWSER_GUARD_MS`, default 1200). Use an egress
allow-list for anything sensitive.

## Email

Each send is recorded in an action ledger before it goes out, with an id bound
to the run and the exact payload, and the relay receives it as
`Idempotency-Key`. Delivery toward the relay is at least once, so the relay
must dedupe; see [Outbound email relay](configuration.md#outbound-email-relay).

## Budgets

`BOT_BUDGET_MONTHLY_USD` and `BOT_BUDGET_DAILY_USD` cap what the workspace
spends on models, per UTC month and day. A run reserves an estimate before it
starts; one that would not fit is blocked with the reason. Spend is counted
after each model step, so the limit can be overshot by the steps in flight
when it runs out: a run past its reservation with no budget left is halted
before its next step. A step whose provider reported no cost is counted and
shown as unknown, never as free.

Vercel Sandbox runtime is charged to the workspace once you set its rate
(`BOT_COMPUTER_USD_PER_HOUR` and friends): each session the computer ran is
charged once it stops, swept before the next run is admitted and whenever the
usage page loads (and by the tick); until a rate is set it is shown as
unpriced. `BOT_JOB_COST_LIMIT_USD` and `BOT_HQ_COST_LIMIT_USD` still cap each
session.

An AI Gateway budget, set in the Vercel dashboard for the team, project or
API key, is a second ceiling under these: Gateway refuses calls once it is
used up, and a job stopped that way is blocked with the reason, as above.

## Data controls

`BOT_ZDR=1` asks AI Gateway for Zero Data Retention on every call that goes
through it: HQ, the teammate, memory, introductions, roster proposals,
embeddings and Jev. Only providers with a no-retention agreement serve those
calls; per request it is free, on Pro and Enterprise teams. `BOT_INFERENCE_REGION=us`
keeps inference in the US for the same calls, at Gateway's higher regional
price. Either can leave a model with no provider: the call fails with a
message naming the setting rather than running somewhere else. Neither
applies to a custom endpoint (`BOT_MODEL_BASE_URL`), which never sees Gateway,
nor to free stealth models, which may keep prompts.

## Rewind

Rewinding a job puts back only what that job owns on the shared computer:
its Bot's folder and the files its journal lists elsewhere. Other Bots'
work is never touched. Files the Bot wrote through the shell outside its
own folder are not in the journal, so a rewind does not restore them.

A rewind cannot undo anything outside the computer. Emails sent after the
chosen step stay sent; the next run's brief lists them as done and not to
repeat. Changes made through connectors (a ticket filed, a page edited) are
not in the action ledger yet, so they are neither undone nor listed: check
the journal before rewinding past one.

## Shell

The Bots' shell runs as a separate unprivileged user behind a network fence,
so it cannot reach the browser, the team's sign-ins, or the gateway key. See
[The Bots' shell](configuration.md#the-bots-shell).

## Your Mac

A paired Mac ([mac.md](mac.md)) does only what its allowlist file names:
commands as argv prefixes (never a shell, never options that run code or
write files), in named folders, with links resolved; apps and sites by
name. The file is owned by root, so the companion's account cannot widen it,
and the companion checks every call against it; the hub's copy only spares
people approval cards for what would be refused. Reads run at once; every
change waits for a person's approval and is a `mac.action` in the ledger.
Approvals are taken on the charm, by voice or a tap on Approve or Deny,
by the owner's choice: anyone near it can answer, so keep it with you.
What cannot be undone (deleting, overwriting, a force push, a form sent) is
approved only by spoken words that name it, never a tap, a bare yes or the
console, and sudo never runs ([mac.md](mac.md), "Three kinds of action").
Which bucket a call lands in is what it would do now: before the card, the
companion probes the Mac, only reading (a push with nothing to send is not
run; `rm` of what is not there, or a write git can undo, is confirm). A
probe that fails, is late or cannot tell makes the call destructive; where
none is possible the static floors stand. The companion probes again right
before running and refuses, asking again, when the call has become riskier
or would do something other than what was approved ([mac.md](mac.md),
"What it would do, checked first"). A
budget, or a question without options, stays in the console. The
companion's client holds only
`hands:mac`, its secret is in the Mac's Keychain, and revoking it
disconnects the Mac at its next poll.

## API tokens

An API token (`docs/http.md`) reaches one workspace, only the routes its
scopes name, for at most 15 minutes (5 by default); a leaked one is worth
that and no more. Its client can be disabled (its tokens stop within 30
seconds), and the signing key rotated without signing anyone out. Tokens never
reach console-only routes: settings, the computer's screen and files,
Telegram, updates, export. A Bearer header that is wrong is refused, never
waved through by Vercel Authentication or an open dev server.

Signing keys are sealed in the store. By default the seal's key lives in the
same store, so anyone who can read the store can mint tokens, as they can
already read connector secrets. Set `BOT_AUTH_SECRET` (a long random value,
in the environment only) and signing keys are sealed with it instead: a copy
of the store alone can then neither verify nor mint. Changing it orphans the
keys sealed under the old value: rotate after changing it.

## Limits

- One computer per deployment, shared by every Bot and workspace. Sign-ins are
  pooled. Use separate deployments for work that must be isolated.
- Backups can be up to `BOT_BACKUP_EVERY_MINUTES` old; browser profiles are not
  archived, the team's sign-ins are. With `BOT_COMPUTER_DRIVE=on` (Vercel) the
  work folders and the browser profiles live on a Vercel Drive instead, so a
  lost machine loses nothing written before it, and only the machine's own
  software and scratch (`/workspace/sessions`) start over. The drive itself is
  open to the computer's root only; a Bot's shell reaches the work folders
  through the same paths and access as before, and never the profiles.
- Egress is open by default so the browser can install itself. Set an
  allow-list before pointing a Bot at anything sensitive.
- Page content is untrusted. An allow-list is the control that holds, not the
  instruction to ignore text on a page.
- A local computer's Chrome runs without its own sandbox unless eve is given
  the seccomp wrapper in `scripts/`; Docker Compose does this by default.
- Delivery is at-least-once. Anything a Bot does outwardly should be idempotent
  or gated on approval.
