import type { Scope } from "./service-auth";

/**
 * What every console route (`agent/channels/ops.ts`) lets an API token do
 * (plan T3.3): the scope a token needs for it, `console` for routes only the
 * console's own sign-in may use (settings, the computer's screen and files,
 * Telegram, updates, QA), or `public` for routes that carry their own guard
 * (sign-in, setup, the internal and webhook routes). `tests/route-scopes.test.ts`
 * fails when a route in `ops.ts` is missing here, so none is left unclassified.
 */
export type RouteAccess = Scope | "console" | "public";

export const ROUTE_ACCESS: Readonly<Record<string, RouteAccess>> = {
  "GET /bot/v1/charm/devices": "charms:write",
  "POST /bot/v1/charm/devices": "charms:write",
  "POST /bot/v1/charm/devices/board": "charms:write",
  "GET /bot/v1/charm/address": "charms:write",
  "PATCH /bot/v1/charm/devices/:id": "charms:write",
  "DELETE /bot/v1/charm/devices/:id": "charms:write",
  "POST /bot/v1/session": "public",
  "POST /bot/v1/session/end": "public",
  "GET /bot/v1/setup/probe": "public",
  "GET /bot/v1/setup": "public",
  "POST /bot/v1/internal/flush": "public",
  "POST /bot/v1/engine/mcp": "public",
  "POST /bot/v1/internal/tick": "public",
  "POST /bot/v1/internal/charm": "public",
  "POST /bot/v1/hooks/connect": "public",
  "GET /bot/v1/oauth/callback": "public",
  "POST /bot/v1/auth/token": "public",
  "POST /bot/v1/hands/mac/hello": "hands:mac",
  "GET /bot/v1/hands/mac/poll": "hands:mac",
  "POST /bot/v1/hands/mac/calls/:callId/result": "hands:mac",
  "POST /bot/v1/charm/ota": "public",
  "POST /bot/v1/charm/ota/activate": "public",
  "POST /bot/v1/charm/session": "public",
  "POST /bot/v1/charm/heard": "public",
  "POST /bot/v1/charm/battery": "public",
  "POST /bot/v1/charm/notes": "public",
  "GET /bot/v1/charm/notes": "public",

  "GET /bot/v1/state": "team:read",
  "GET /bot/v1/version": "team:read",
  "GET /bot/v1/memory": "team:read",
  "GET /bot/v1/usage": "team:read",
  "GET /bot/v1/recipes": "team:read",
  "GET /bot/v1/connectors": "team:read",

  "POST /bot/v1/bots": "team:write",
  "POST /bot/v1/bots/propose": "team:write",
  "POST /bot/v1/bots/batch": "team:write",
  "PATCH /bot/v1/bots/:botId": "team:write",
  "POST /bot/v1/bots/:botId/duplicate": "team:write",
  "DELETE /bot/v1/bots/:botId": "team:write",
  "POST /bot/v1/memory/:slot": "team:write",
  "POST /bot/v1/memory/:slot/fields": "team:write",
  "PATCH /bot/v1/memory/:slot/:id": "team:write",
  "DELETE /bot/v1/memory/:slot/:id": "team:write",

  "GET /bot/v1/rooms/:room/stream": "rooms:read",
  "GET /bot/v1/rooms/:room/length": "rooms:read",
  "GET /bot/v1/jobs/:jobId": "rooms:read",
  "GET /bot/v1/artifacts/:artifactId": "rooms:read",
  "GET /bot/v1/proposals/:actionId": "rooms:read",
  "POST /bot/v1/rooms/:room/messages": "rooms:write",
  "POST /bot/v1/rooms/:room/prewarm": "rooms:write",
  "POST /bot/v1/rooms/:room/recover": "rooms:write",
  "POST /bot/v1/rooms/:room/fork": "rooms:write",
  "POST /bot/v1/rooms/:room/respond": "rooms:write",
  "POST /bot/v1/rooms/:room/cancel": "rooms:write",
  "POST /bot/v1/rooms/:room/reset": "rooms:write",
  "POST /bot/v1/proposals/:actionId": "rooms:write",
  "POST /bot/v1/voice/transcribe": "rooms:write",
  "POST /bot/v1/charm/promised": "rooms:write",
  "POST /bot/v1/voice/speak": "rooms:write",
  "GET /bot/v1/voice": "rooms:read",

  "PATCH /bot/v1/jobs/:jobId": "jobs:write",
  "DELETE /bot/v1/jobs/:jobId": "jobs:write",
  "POST /bot/v1/jobs/:jobId/rewind": "jobs:write",

  "POST /bot/v1/connectors": "connectors:write",
  "PATCH /bot/v1/connectors/:connectorId": "connectors:write",
  "DELETE /bot/v1/connectors/:connectorId": "connectors:write",
  "POST /bot/v1/connectors/:connectorId/oauth/start": "connectors:write",
  "POST /bot/v1/connectors/:connectorId/oauth/disconnect": "connectors:write",
  "POST /bot/v1/connectors/:connectorId/reviewed-reads": "connectors:write",
  "POST /bot/v1/connectors/:connectorId/key": "connectors:write",
  "POST /bot/v1/connectors/:connectorId/check": "connectors:write",
};

/** Every route not above is the console's alone; listed so the test can tell "console" from "forgotten". */
export const CONSOLE_ROUTES: readonly string[] = [
  "GET /bot/v1/settings", "POST /bot/v1/settings/rebuild", "PUT /bot/v1/settings", "GET /bot/v1/models", "PUT /bot/v1/models",
  "GET /bot/v1/hooks/recent", "GET /bot/v1/telegram", "POST /bot/v1/telegram", "POST /bot/v1/telegram/pair", "POST /bot/v1/telegram/test",
  "DELETE /bot/v1/telegram", "GET /bot/v1/push", "PUT /bot/v1/push/prefs", "POST /bot/v1/push/devices", "DELETE /bot/v1/push/devices/:id",
  "POST /bot/v1/push/test", "POST /bot/v1/update", "GET /bot/v1/update", "PATCH /bot/v1/profile", "DELETE /bot/v1/recipes/:recipeId",
  "GET /bot/v1/export", "POST /bot/v1/jobs/sweep", "POST /bot/v1/qa/jobs/:jobId/crash", "POST /bot/v1/qa/build/bump",
  "POST /bot/v1/qa/computer/replace", "GET /bot/v1/bots/:botId/screen", "POST /bot/v1/bots/:botId/computer/browser",
  "POST /bot/v1/bots/:botId/computer/control", "POST /bot/v1/bots/:botId/computer/control/heartbeat", "POST /bot/v1/bots/:botId/computer/viewing",
  "POST /bot/v1/bots/:botId/computer/release", "POST /bot/v1/bots/:botId/computer/handback", "GET /bot/v1/bots/:botId/computer/frame",
  "POST /bot/v1/bots/:botId/computer/input", "GET /bot/v1/computer/files", "GET /bot/v1/computer/files/content", "POST /bot/v1/computer/files",
  "DELETE /bot/v1/computer/files", "GET /bot/v1/auth/clients", "POST /bot/v1/auth/clients", "GET /bot/v1/hands/macs", "DELETE /bot/v1/auth/clients/:clientId",
  "POST /bot/v1/auth/keys/rotate",
];

const patterns = Object.entries(ROUTE_ACCESS).map(([route, access]) => {
  const [method, path] = route.split(" ") as [string, string];
  const regex = new RegExp(`^${path.replace(/:[a-zA-Z]+/g, "[^/]+")}$`);
  return { method, regex, access, literal: !path.includes(":") };
});

/** The scope a token needs for this request, or null when no token may make it. */
export function scopeFor(method: string, pathname: string): Scope | null {
  const path = pathname.replace(/\/+$/, "");
  // A literal path wins over a pattern (`/bots/propose` over `/bots/:botId`).
  const match = patterns.find((p) => p.literal && p.method === method && p.regex.test(path)) ?? patterns.find((p) => p.method === method && p.regex.test(path));
  return match === undefined || match.access === "console" || match.access === "public" ? null : match.access;
}
