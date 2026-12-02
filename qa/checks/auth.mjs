import { expect } from "../harness.mjs";

/**
 * API clients and short-lived tokens (plan T4.2): a client trades its secret
 * for a token; the token opens only what its scopes allow, survives a key
 * rotation, and dies with its client. Rotating is the owner's, so with a
 * tenant QA token that step only checks the refusal.
 */
const raw = (url, path, { method = "GET", token, body } = {}) =>
  fetch(`${url.replace(/\/+$/, "")}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

export default [
  {
    name: "auth: a client's token opens its scopes and nothing more",
    run: async ({ call, url }) => {
      const made = await call("/bot/v1/auth/clients", { method: "POST", body: { name: "QA client", scopes: ["team:read"] } });
      expect(made.status, 201, "creating a client", { body: made.body });
      const { client, secret } = made.body;
      try {
        const listed = await call("/bot/v1/auth/clients");
        expect(JSON.stringify(listed.body).includes(secret), false, "the secret is never listed");
        const issued = await raw(url, "/bot/v1/auth/token", { method: "POST", body: { client_id: client.id, client_secret: secret } });
        expect(issued.status, 200, "the token request");
        const { access_token: token, expires_in: life } = await issued.json();
        expect(life, 300, "a token lives five minutes by default");
        expect((await raw(url, "/bot/v1/state", { token })).status, 200, "a read its scope covers");
        expect((await raw(url, "/bot/v1/rooms/desk/messages", { method: "POST", token, body: { message: "hi" } })).status, 403, "a write outside its scope");
        expect((await raw(url, "/bot/v1/settings", { token })).status, 403, "a console-only route");
        expect((await raw(url, "/bot/v1/auth/clients", { token })).status, 403, "managing clients with a token");
        const wrong = await raw(url, "/bot/v1/auth/token", { method: "POST", body: { client_id: client.id, client_secret: `${secret}x` } });
        expect(wrong.status, 401, "a wrong secret");
        const rotate = await call("/bot/v1/auth/keys/rotate", { method: "POST", body: {} });
        if (rotate.status === 200) expect((await raw(url, "/bot/v1/state", { token })).status, 200, "the old token after a rotation");
        else expect(rotate.status, 403, "a tenant rotating the deployment's keys", { body: rotate.body });
        return `client ${client.id}, rotation ${rotate.status === 200 ? "done" : "refused to a tenant"}`;
      } finally {
        const off = await call(`/bot/v1/auth/clients/${encodeURIComponent(client.id)}`, { method: "DELETE" });
        expect(off.status, 200, "disabling the client", { body: off.body });
        const after = await raw(url, "/bot/v1/auth/token", { method: "POST", body: { client_id: client.id, client_secret: secret } });
        expect(after.status, 401, "a disabled client's token request");
      }
    },
  },
  {
    name: "auth: a forged token is refused",
    run: async ({ url }) => {
      const forged = "eyJhbGciOiJIUzI1NiIsImtpZCI6ImtleV94In0.eyJ3cyI6InFhIn0.AAAA";
      expect((await raw(url, "/bot/v1/state", { token: forged })).status, 401, "a token nobody signed");
    },
  },
];
