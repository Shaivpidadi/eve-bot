import { beforeEach, describe, expect, it, vi } from "vitest";

/** API clients (plan T1): made per workspace, secret shown once, kept as a hash. */
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
});

const load = () => import("../agent/lib/service-auth");

describe("API clients", () => {
  it("are made with a secret that is returned once and stored only as a hash", async () => {
    const auth = await load();
    const { client, secret } = await auth.createClient({ workspaceId: "acme", name: " CI deploys ", scopes: ["rooms:write", "rooms:write"], by: "owner" });
    expect(client).toMatchObject({ workspaceId: "acme", name: "CI deploys", scopes: ["rooms:write"], disabled: false });
    expect(client.id).toMatch(/^acme\.cli_[a-z0-9]+$/);
    expect(JSON.stringify(client)).not.toContain(secret);
    const { store } = await import("../agent/lib/store/index");
    const stored = (await store().get(`auth/clients/acme/${client.id}.json`))!.value;
    expect(stored).not.toContain(secret);
    expect(stored).toContain("secretHash");
    expect(JSON.stringify(await auth.listClients("acme"))).not.toContain("secretHash");
  });

  it("prove themselves with id and secret, until disabled", async () => {
    const auth = await load();
    const { client, secret } = await auth.createClient({ workspaceId: "acme", name: "bot", scopes: ["team:read"], by: "owner" });
    expect((await auth.verifyClient(client.id, secret))?.id).toBe(client.id);
    expect(await auth.verifyClient(client.id, `${secret}x`)).toBeNull();
    expect(await auth.verifyClient("acme.cli_nope", secret)).toBeNull();
    await auth.disableClient("acme", client.id);
    expect(await auth.verifyClient(client.id, secret)).toBeNull();
  });

  it("are listed per workspace only", async () => {
    const auth = await load();
    await auth.createClient({ workspaceId: "acme", name: "a", scopes: ["team:read"], by: "owner" });
    await auth.createClient({ workspaceId: "globex", name: "g", scopes: ["team:read"], by: "owner" });
    expect((await auth.listClients("acme")).map((c) => c.name)).toEqual(["a"]);
  });

  it("refuse a client with no name or no known scope", async () => {
    const auth = await load();
    await expect(auth.createClient({ workspaceId: "acme", name: " ", scopes: ["team:read"], by: "o" })).rejects.toThrow("needs a name");
    await expect(auth.createClient({ workspaceId: "acme", name: "x", scopes: ["root" as never], by: "o" })).rejects.toThrow("at least one scope");
  });

  it("name their workspace in their id", async () => {
    const { clientWorkspace } = await load();
    expect(clientWorkspace("acme-co.cli_k3f9x2")).toBe("acme-co");
    for (const bad of ["cli_k3f9x2", ".cli_x", "acme.", "ac/me.cli_x", "acme.key_x"]) expect(clientWorkspace(bad)).toBeNull();
  });
});

describe("exports", () => {
  it("leave signing keys and client hashes out when secrets are off", async () => {
    const { isSecretKey } = await import("../agent/lib/store/transfer");
    expect(isSecretKey("auth/keys.json")).toBe(true);
    expect(isSecretKey("auth/clients/acme/acme.cli_x.json")).toBe(true);
    expect(isSecretKey("jobs/acme/job_1.json")).toBe(false);
  });
});
