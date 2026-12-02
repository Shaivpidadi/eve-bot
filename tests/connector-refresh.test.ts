import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An OAuth connector's token refresh under concurrency (review finding F1).
 * The fake token endpoint rotates refresh tokens and refuses a reused one, as
 * OAuth 2.1 providers with reuse detection do.
 */
function rotatingServer() {
  let current = "refresh-0";
  let issued = 0;
  const calls: string[] = [];
  const fetcher = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body ?? ""));
    const presented = body.get("refresh_token") ?? "";
    calls.push(presented);
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (presented !== current) return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "content-type": "application/json" } });
    issued += 1;
    current = `refresh-${issued}`;
    return new Response(JSON.stringify({ access_token: `access-${issued}`, refresh_token: current, expires_in: 3600, token_type: "Bearer" }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetcher, calls, current: () => current };
}

const metadata = { issuer: "https://auth.example", authorizationEndpoint: "https://auth.example/authorize", tokenEndpoint: "https://auth.example/token", registrationEndpoint: null, resource: "https://mcp.example/mcp", scopes: [] };
const client = { clientId: "client", clientSecret: null, redirectUri: "https://bot.example/cb", registeredAt: "2026-12-01T00:00:00.000Z" };

describe("OAuth connector refresh", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("BOT_STORE", "memory");
  });

  async function setup() {
    const connectors = await import("../agent/lib/connectors");
    const store = await import("../agent/lib/store/index");
    const due = { accessToken: "access-0", refreshToken: "refresh-0", expiresAt: Date.now() + 60_000, scope: null };
    const connector = {
      id: "c1",
      workspaceId: "default",
      auth: { kind: "oauth", metadata, client, sealed: await connectors.sealTokens(due), connectedAt: "2026-12-01T00:00:00.000Z" },
    } as unknown as import("../agent/lib/connectors").Connector;
    await store.writeDoc("connectors/default/c1.json", connector);
    const stored = async () => {
      const doc = await store.readDoc<typeof connector>("connectors/default/c1.json");
      return doc!.value;
    };
    return { connectors, connector, stored };
  }

  it("refreshes once for callers that arrive together, and saves the rotated token", async () => {
    const { connectors, connector, stored } = await setup();
    const server = rotatingServer();
    const answers = await Promise.all([1, 2, 3].map(() => connectors.connectorToken(connector, server.fetcher)));
    expect(server.calls).toEqual(["refresh-0"]);
    expect(answers.map((answer) => answer?.token)).toEqual(["access-1", "access-1", "access-1"]);
    const after = await connectors.connectorToken(await stored(), server.fetcher);
    expect(after?.token).toBe("access-1");
    expect(server.calls).toHaveLength(1);
  });

  it("uses the stored tokens when the caller's copy is stale, instead of reusing an old refresh token", async () => {
    const { connectors, connector } = await setup();
    const server = rotatingServer();
    await connectors.connectorToken(connector, server.fetcher);
    // `connector` still holds the sealed refresh-0 set; the store has refresh-1.
    const again = await connectors.connectorToken(connector, server.fetcher);
    expect(again?.token).toBe("access-1");
    expect(server.calls).toEqual(["refresh-0"]);
  });
});
