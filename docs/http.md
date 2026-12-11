# HTTP API

Everything the console does goes through `/bot/v1`, so anything else can too.
Send `Authorization: Bearer <console token>`, or better, a short-lived API
token (below). Rooms are `desk` for HQ and `bot-<botId>` for a Bot.

## API tokens

A program that calls the API gets a client of its own instead of a console
password: it reaches one workspace, only the routes its scopes allow, and its
tokens die in minutes. Make one from the console (signed in to the workspace;
a token cannot make clients), keep the secret, which is shown once:

```bash
curl -X POST localhost:3000/bot/v1/auth/clients -H 'content-type: application/json' -d '{"name":"CI","scopes":["rooms:write","rooms:read"]}'
# → {"client":{"id":"default.cli_k3f9x2",…},"secret":"bsk_…"}
curl -X POST localhost:3000/bot/v1/auth/token -H 'content-type: application/json' -d '{"client_id":"default.cli_k3f9x2","client_secret":"bsk_…"}'
# → {"access_token":"eyJ…","token_type":"Bearer","expires_in":300,"scope":"rooms:write rooms:read"}
curl -H 'authorization: Bearer eyJ…' localhost:3000/bot/v1/state      # 403: team:read was not granted
```

- **Refresh** from `expires_in` (seconds; ask for up to 900 with
  `"expires_in"`), not from the token's `exp` against your own clock. Ask for
  fewer scopes with `"scope":"rooms:read"`.
- **Scopes**: `rooms:read`, `rooms:write`, `jobs:write`, `team:read`,
  `team:write`, `connectors:write`, `hands:mac` for a paired Mac's
  companion (below), and `charms:write` for the Mac app that sets up and
  pairs charms (`/bot/v1/charm/devices`). Settings, the
  computer's screen and files, Telegram, push, updates and export are the
  console's alone; every route's scope is listed in
  `agent/lib/route-scopes.ts`.
- **Revoke**: `curl -X DELETE localhost:3000/bot/v1/auth/clients/<id>`; its
  tokens stop within 30 seconds. `GET /bot/v1/auth/clients` lists them.
- **Rotate** the signing key (owner only):
  `curl -X POST localhost:3000/bot/v1/auth/keys/rotate`. Tokens already out
  keep working until they expire; nobody is signed out of the console.
- A wrong or expired token is answered 401, a route outside its scopes 403.
  Token requests are limited to 30 a minute per address and 10 per client.

## Talk to a room

```bash
curl -X POST localhost:3000/bot/v1/rooms/desk/messages -H 'content-type: application/json' -d '{"message":"Who is on the team?"}'
curl -N 'localhost:3000/bot/v1/rooms/desk/stream?startIndex=0'          # NDJSON, live
curl -X POST localhost:3000/bot/v1/rooms/desk/respond -H 'content-type: application/json' -d '{"responses":[{"requestId":"<id>","optionId":"approve"}]}'
curl -X POST localhost:3000/bot/v1/rooms/desk/reset                       # start the thread over
curl -X POST localhost:3000/bot/v1/rooms/desk/recover -H 'content-type: application/json' -d '{"message":"…"}'  # a thread that stopped answering: fresh session, message sent again
```

## The team

```bash
curl localhost:3000/bot/v1/state                                          # roster, presence, feed
curl -X POST localhost:3000/bot/v1/bots -H 'content-type: application/json' -d '{"name":"Ava","role":"Inbound sales follow-up","persona":"Warm and brief."}'
curl -X PATCH localhost:3000/bot/v1/bots/<id> -H 'content-type: application/json' -d '{"status":"paused","pinned":true,"section":"Sales"}'
curl -X POST localhost:3000/bot/v1/bots/<id>/duplicate
curl -X DELETE localhost:3000/bot/v1/bots/<id>
curl -X DELETE localhost:3000/bot/v1/jobs/<id>                            # cancel a job durably
```

## Connectors

```bash
curl -X POST localhost:3000/bot/v1/connectors -H 'content-type: application/json' -d '{"catalog":"linear"}'      # add a connector; OAuth ones then need a sign-in
curl -X POST localhost:3000/bot/v1/connectors/<id>/oauth/start                                                 # the consent URL to open; the server sends the browser back to /bot/v1/oauth/callback
curl -X POST localhost:3000/bot/v1/connectors/<id>/reviewed-reads -H 'content-type: application/json' -d '{"tools":["list_issues"]}'  # confirm guessed reads for HQ; no "tools" = all of them
```

## Pairing a charm the app set up

The Mac app sets a charm up over Bluetooth and reads its identity there
([decisions/0006](decisions/0006-charm-setup-app.md)), then pairs it with a
`charms:write` token. `202` until the charm has asked the hub, `201` once
paired, `200` when it already was, `409` when it is another workspace's.

```bash
curl -X POST $HUB/bot/v1/charm/devices/board -H "authorization: Bearer $TOKEN" \
  -d '{"deviceId":"aa:bb:cc:dd:ee:ff","clientId":"<from the charm>","name":"Desk"}'
```

## A paired Mac

A Mac's companion ([mac.md](mac.md)) signs in with a client that holds only
`hands:mac`; its client id is the Mac's id, and revoking the client
disconnects it.

```bash
curl -X POST localhost:3000/bot/v1/hands/mac/hello -H 'authorization: Bearer eyJ…' -d '{"name":"Studio","version":"0.1.0","allowlist":{…}}'  # once at start: what it allows
curl localhost:3000/bot/v1/hands/mac/poll -H 'authorization: Bearer eyJ…'                      # → {"calls":[{"id":"mcall_…","tool":"run","args":{…},"change":false}]}, claimed for it
curl -X POST localhost:3000/bot/v1/hands/mac/calls/<id>/result -H 'authorization: Bearer eyJ…' -d '{"ok":true,"result":{…}}'  # or {"ok":false,"error":"…"}
curl localhost:3000/bot/v1/hands/macs                                                           # console: the paired Macs, online or not
```

A Mac that has not polled for 20 s is offline, and a call has a deadline: an
expired one never runs, and a late result is dropped.

## The front door

The public pages are readable by agents too: `/`, `/about`, `/contact`, and
`/privacy` answer `Accept: text/markdown` with Markdown, unknown paths answer
404 the same way, `/llms.txt` says when to reach for Bot, and `/sitemap.xml`
lists the public pages. The console and `/eve` stay out of all of it.
