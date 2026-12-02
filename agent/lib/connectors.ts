import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import { catalogEntry, guessedReads, isReviewedRead, mergePolicy, type CatalogEntry, type ConnectorGate, type ConnectorKeyKind, type ToolEffect, type ToolPolicy } from "./catalog";
import { authorizeUrl, beginPkce, discover, exchangeCode, needsRefresh, type OAuthClient, type OAuthMetadata, refreshTokens, registerClient, type TokenSet } from "./connector-oauth";
import { computerKey } from "./computer/keys";
import { CONNECT_ID, connectSignIn, connectSignOut, connectToken } from "./connector-connect";
import { newId } from "./ids";
import { watchToolPolicy } from "./jev-watch";
import { createDoc, deleteDoc, listDocs, readDoc, updateDoc, writeDoc } from "./store";

/**
 * Connectors: the services the team connected, for every Bot.
 *
 * They are account-wide: every Bot in the workspace can use every enabled
 * connector, and a Bot prefers a connector over clicking through a website
 * that offers one. A connector is an MCP server that speaks Streamable HTTP,
 * either a built-in one from the catalog (`catalog.ts`), added by name, or a
 * custom address the team pastes, with no key, a bearer key, or a key in a
 * custom header. Keys are stored encrypted and decrypted only inside a Bot's
 * connection; the model never sees them.
 */
export type { ConnectorGate, ConnectorKeyKind };

type SealedAuth =
  | { readonly kind: "none" }
  | { readonly kind: "bearer"; readonly sealed: string }
  | { readonly kind: "header"; readonly header: string; readonly sealed: string }
  | {
      readonly kind: "oauth";
      readonly metadata: OAuthMetadata;
      /** This app, registered with the server for one redirect URI; null until the first connect. */
      readonly client: OAuthClient | null;
      /** The token set, sealed; null until the person has signed in, or after they disconnect. */
      readonly sealed: string | null;
      readonly connectedAt: string | null;
    }
  | {
      /** Signed in through Vercel Connect (see `connector-connect.ts`): the token lives there, never here. */
      readonly kind: "connect";
      /** Connect's connector UID or key, such as `linear/acme-linear`. */
      readonly connector: string;
      /** When the workspace's grant was last seen working; null until someone signs in. */
      readonly connectedAt: string | null;
    };

export interface ConnectorCheck {
  readonly ok: boolean;
  readonly at: string;
  readonly tools: readonly string[];
  readonly error: string | null;
}

export interface Connector {
  readonly id: string;
  readonly workspaceId: string;
  /** The connection name a Bot calls tools under: `<name>__<tool>`. */
  readonly name: string;
  readonly label: string;
  /** The catalog entry this came from, or null for a custom server. */
  readonly catalog: string | null;
  readonly url: string;
  readonly description: string;
  readonly auth: SealedAuth;
  readonly enabled: boolean;
  /** When a person is asked before a Bot uses it: never, before changes, or before every first use. */
  readonly gate: ConnectorGate;
  /**
   * What each of the server's tools does, read or write, as this workspace has
   * it recorded. Set from the tool names when the connector is added, and the
   * operator's to correct. A tool missing from it counts as a write.
   */
  readonly policy?: ToolPolicy;
  /**
   * Tools whose `policy` entry a person set on the Connectors page, as
   * opposed to the name-based guess. Only a reviewed read (or one the catalog
   * vouches for) is offered to HQ. Absent on connectors stored before this
   * existed, which makes every entry they have a guess.
   */
  readonly reviewed?: readonly string[];
  /**
   * Bumped on every change to who may do what with this connector: on or off,
   * gate, tool switches, policy, the tool list, the key, the sign-in. An
   * approval is recorded with the version it was given under and counts only
   * while that is still the live one, so a decision made under old settings
   * (an approval "once") is not reused (see `connector-connection.ts`).
   * Absent means 0.
   */
  readonly permissionVersion?: number;
  /** Tools the operator switched off; Bots and HQ never see them. Absent means all on. */
  readonly disabledTools?: readonly string[];
  readonly check: ConnectorCheck;
  readonly createdAt: string;
  readonly createdBy: string;
}

/** What the console sees: which kind of key, never the key; for OAuth, whether someone has signed in. */
export type PublicConnector = Omit<Connector, "auth"> & {
  readonly auth: {
    readonly kind: ConnectorKeyKind;
    readonly header?: string;
    readonly connected?: boolean;
    readonly connectedAt?: string | null;
    readonly issuer?: string;
    /** For a Vercel Connect connector, which one. */
    readonly connector?: string;
  };
};

export interface ConnectorInput {
  /** A catalog id fills in the address, key kind, and description; the rest is custom. */
  readonly catalog?: string;
  readonly label?: string;
  readonly url?: string;
  readonly description?: string;
  readonly key?: { readonly kind?: ConnectorKeyKind; readonly header?: string; readonly secret?: string };
  /** A Vercel Connect connector to sign in through instead (`linear/acme-linear`); the address is still the server's. */
  readonly connect?: string;
  readonly gate?: ConnectorGate;
}

const LABEL_MAX = 60;
const DESCRIPTION_MAX = 400;
const SECRET_MAX = 4_000;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const PROBE_TIMEOUT_MS = 15_000;

const key = (workspaceId: string, id: string) => `connectors/${workspaceId}/${id}.json`;

export async function listConnectors(workspaceId: string): Promise<Connector[]> {
  const connectors = await listDocs<Connector>(`connectors/${workspaceId}/`);
  return connectors.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export async function getConnector(workspaceId: string, id: string): Promise<Connector | null> {
  return (await readDoc<Connector>(key(workspaceId, id)))?.value ?? null;
}

export function publicConnector(connector: Connector): PublicConnector {
  const auth =
    connector.auth.kind === "header"
      ? { kind: "header" as const, header: connector.auth.header }
      : connector.auth.kind === "oauth"
        ? { kind: "oauth" as const, connected: connector.auth.sealed !== null, connectedAt: connector.auth.connectedAt, issuer: connector.auth.metadata.issuer }
        : connector.auth.kind === "connect"
          ? { kind: "connect" as const, connected: connector.auth.connectedAt !== null, connectedAt: connector.auth.connectedAt, connector: connector.auth.connector }
          : { kind: connector.auth.kind };
  return { ...connector, auth };
}

/** The connector's permission version; see `Connector.permissionVersion`. */
export const permissionVersion = (connector: Pick<Connector, "permissionVersion">): number => connector.permissionVersion ?? 0;

/**
 * The next permission version, for a record that changes who may do what.
 * Always applied inside the same `updateDoc` as the change itself, so the two
 * land together. A write retried after a false conflict bumps twice, which is
 * harmless: the version only has to differ, never to count.
 */
const bump = (connector: Pick<Connector, "permissionVersion">) => ({ permissionVersion: permissionVersion(connector) + 1 });

/** A connector that signs in (through the server's own OAuth, or Vercel Connect) and has not yet. */
export const needsConnect = (connector: Connector): boolean =>
  (connector.auth.kind === "oauth" && connector.auth.sealed === null) || (connector.auth.kind === "connect" && connector.auth.connectedAt === null);

const GATES: readonly ConnectorGate[] = ["none", "writes", "all"];

/**
 * Checks the input, reaches the server with it, and stores the connector only
 * if that worked. A catalog id supplies the address, key kind, description,
 * and default gate; a custom server supplies them itself.
 */
export async function addConnector(
  workspaceId: string,
  createdBy: string,
  input: ConnectorInput,
): Promise<{ ok: true; connector: Connector } | { ok: false; error: string }> {
  const entry: CatalogEntry | undefined = input.catalog === undefined ? undefined : catalogEntry(input.catalog);
  if (input.catalog !== undefined && entry === undefined) return { ok: false, error: "That is not a connector Bot knows." };

  const label = (input.label ?? entry?.label ?? "").trim().slice(0, LABEL_MAX);
  if (label === "") return { ok: false, error: "Give the connector a name." };
  const url = checkUrl(entry?.url ?? input.url ?? "");
  if (typeof url !== "string") return { ok: false, error: url.error };
  const via = input.connect?.trim() ?? "";
  if (via !== "" && !CONNECT_ID.test(via)) return { ok: false, error: "That is not a Vercel Connect connector. Use its UID, such as linear/acme-linear (vercel connect list)." };
  let kind: ConnectorKeyKind = via !== "" ? "connect" : (entry?.key.kind ?? input.key?.kind ?? "none");
  const header = entry?.key.header ?? input.key?.header ?? "";
  const secret = input.key?.secret?.trim() ?? "";
  if (kind === "connect" && via === "") return { ok: false, error: "Name the Vercel Connect connector to sign in through." };
  if (kind !== "none" && kind !== "oauth" && kind !== "connect" && (secret === "" || secret.length > SECRET_MAX)) {
    return { ok: false, error: entry === undefined ? "Paste the key the server expects." : `Paste a ${entry.label} key.` };
  }
  if (kind === "header" && !HEADER_NAME.test(header)) {
    return { ok: false, error: "Header names use letters, digits, and dashes, such as X-Api-Key." };
  }
  const gate: ConnectorGate = input.gate !== undefined && GATES.includes(input.gate) ? input.gate : (entry?.gate ?? "none");

  // A server that runs its own OAuth is connected in two steps: saved now, signed in from the page.
  // A custom server added with no key is asked what it wants, so one that needs OAuth gets it without anyone knowing the word.
  let oauth: OAuthMetadata | null = null;
  if (kind === "oauth" || (kind === "none" && entry === undefined)) {
    const found = await discover(url);
    if (found.kind === "oauth") {
      oauth = found.metadata;
      kind = "oauth";
    } else if (kind === "oauth") {
      return { ok: false, error: found.kind === "unreachable" ? found.error : "This server does not sign people in on its own; it needs a key." };
    }
  }

  // Through Vercel Connect, the workspace may have signed in already (a connector added again).
  let connectedAt: string | null = null;
  let probe: ConnectorCheck;
  if (kind === "connect") {
    let token: { readonly token: string } | null;
    try {
      token = await connectToken(via, workspaceId);
    } catch (error) {
      return { ok: false, error: `Vercel Connect did not answer for ${via}: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (token !== null) connectedAt = new Date().toISOString();
    probe = token === null ? { ok: false, at: new Date().toISOString(), tools: [], error: "Connect to finish setting it up." } : await probeMcp(url, { authorization: `Bearer ${token.token}` });
  } else {
    probe = oauth !== null ? { ok: false, at: new Date().toISOString(), tools: [], error: "Connect to finish setting it up." } : await probeMcp(url, headersFor(kind, header, secret));
    if (oauth === null && !probe.ok) return { ok: false, error: probe.error ?? "The server did not answer like an MCP server." };
  }

  const existing = await listConnectors(workspaceId);
  if (entry !== undefined && existing.some((current) => current.catalog === entry.id)) {
    return { ok: false, error: `${entry.label} is already connected.` };
  }
  const now = new Date().toISOString();
  const connector: Connector = {
    id: newId("conn"),
    workspaceId,
    name: uniqueName(entry?.id ?? label, existing.map((current) => current.name)),
    label,
    catalog: entry?.id ?? null,
    url,
    description:
      input.description?.trim().slice(0, DESCRIPTION_MAX) ||
      entry?.description ||
      `${label}: tools from ${new URL(url).host}. ${probe.tools.slice(0, 8).join(", ")}`.slice(0, DESCRIPTION_MAX),
    auth:
      kind === "connect"
        ? { kind: "connect", connector: via, connectedAt }
        : oauth !== null
          ? { kind: "oauth", metadata: oauth, client: null, sealed: null, connectedAt: null }
          : await seal(kind, header, secret),
    enabled: true,
    gate,
    policy: mergePolicy(undefined, probe.tools),
    reviewed: [],
    permissionVersion: 1,
    check: probe,
    createdAt: now,
    createdBy,
  };
  // A fresh id: create-only, so a clash can never overwrite another connector.
  await createDoc(key(workspaceId, connector.id), connector);
  // A second opinion on the classification, recorded only; nothing here defers to it.
  await watchToolPolicy(workspaceId, connector.id, probe.tools, connector.policy ?? {});
  return { ok: true, connector };
}

export async function updateConnector(
  workspaceId: string,
  id: string,
  patch: {
    enabled?: boolean;
    gate?: ConnectorGate;
    description?: string;
    /** What the server offers now; on success the policy is merged over the new tool list (a guess for anything new). */
    check?: ConnectorCheck;
    /** An operator's decisions about what a tool does, merged over what is recorded and marked reviewed. */
    policy?: Readonly<Record<string, ToolEffect>>;
    /** Tools switched on (true) or off (false), merged over what is recorded. */
    tools?: Readonly<Record<string, boolean>>;
  },
): Promise<Connector | null> {
  return updateDoc<Connector>(key(workspaceId, id), (current) => {
    if (current === null) return null;
    const disabled = new Set(current.disabledTools ?? []);
    for (const [tool, on] of Object.entries(patch.tools ?? {})) if (on) disabled.delete(tool); else disabled.add(tool);
    const gate = patch.gate === undefined || !GATES.includes(patch.gate) ? undefined : patch.gate;
    // The operator's decisions first, then a successful check re-fits the whole policy to the tools the server lists now.
    let policy: ToolPolicy | undefined = patch.policy === undefined ? current.policy : { ...current.policy, ...patch.policy };
    let reviewed = patch.policy === undefined ? current.reviewed : [...new Set([...(current.reviewed ?? []), ...Object.keys(patch.policy)])].sort();
    if (patch.check?.ok === true) {
      policy = mergePolicy(policy, patch.check.tools, reviewed);
      reviewed = (reviewed ?? []).filter((tool) => patch.check?.tools.includes(tool));
    }
    const permissions = patch.enabled !== undefined || gate !== undefined || patch.check !== undefined || patch.policy !== undefined || patch.tools !== undefined;
    return {
      ...current,
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(gate === undefined ? {} : { gate }),
      ...(patch.description === undefined ? {} : { description: patch.description.trim().slice(0, DESCRIPTION_MAX) }),
      ...(patch.check === undefined ? {} : { check: patch.check }),
      ...(policy === undefined ? {} : { policy }),
      ...(reviewed === undefined ? {} : { reviewed }),
      ...(patch.tools === undefined ? {} : { disabledTools: [...disabled].sort() }),
      ...(permissions ? bump(current) : {}),
    };
  });
}

/**
 * Confirms, in one operator action, that tools guessed to read do only read,
 * so HQ may use them: the upgrade path for connectors stored before HQ needed
 * reviewed reads, which otherwise means one "reads?" click per tool.
 *
 * Only a tool that is a guessed read on the record as it stands when the write
 * lands (`guessedReads`) is marked reviewed; anything else asked for — a
 * write, a switched-off tool, one already reviewed, one the server no longer
 * lists — is left alone and reported back as skipped. `tools` omitted means
 * every guessed read. The policy entry stays "read" (it already is), the
 * permission version moves once in the same write, and nothing moves when
 * there was nothing to confirm.
 */
export async function confirmGuessedReads(
  workspaceId: string,
  id: string,
  tools?: readonly string[],
): Promise<{ connector: Connector; confirmed: string[]; skipped: string[] } | null> {
  let confirmed: string[] = [];
  let skipped: string[] = [];
  const updated = await updateDoc<Connector>(key(workspaceId, id), (current) => {
    if (current === null) return null;
    const guessed = guessedReads(current);
    const wanted = tools === undefined ? guessed : [...new Set(tools)];
    confirmed = wanted.filter((tool) => guessed.includes(tool));
    skipped = wanted.filter((tool) => !guessed.includes(tool));
    if (confirmed.length === 0) return current;
    const policy: Record<string, ToolEffect> = { ...current.policy };
    for (const tool of confirmed) policy[tool] = "read";
    return {
      ...current,
      policy,
      reviewed: [...new Set([...(current.reviewed ?? []), ...confirmed])].sort(),
      ...bump(current),
    };
  });
  return updated === null ? null : { connector: updated, confirmed, skipped };
}

/**
 * The tools a connector offers right now: what the server listed at the last
 * check, less what the operator switched off, and for HQ only the reads a
 * person (or the catalog) stands behind. A read guessed from a name alone is
 * not enough for HQ, which has no approval gate at all.
 */
export function allowedTools(
  connector: Pick<Connector, "check" | "disabledTools" | "policy" | "reviewed"> & { readonly catalog?: string | null },
  options: { readonly readsOnly?: boolean } = {},
): string[] {
  const off = new Set(connector.disabledTools ?? []);
  return connector.check.tools.filter((tool) => !off.has(tool) && (!options.readsOnly || isReviewedRead(connector, tool)));
}

/**
 * Swaps the key a connector uses, after proving the server accepts the new one.
 * The old key stays until then, so a typo never breaks a working connector.
 */
export async function replaceKey(
  workspaceId: string,
  id: string,
  input: { readonly kind?: ConnectorKeyKind; readonly header?: string; readonly secret: string },
): Promise<{ ok: true; connector: Connector } | { ok: false; error: string }> {
  const current = await getConnector(workspaceId, id);
  if (current === null) return { ok: false, error: "no such connector" };
  if (current.auth.kind === "oauth" || current.auth.kind === "connect") return { ok: false, error: "This connector signs in; reconnect it instead of pasting a key." };
  const kind: ConnectorKeyKind = input.kind ?? current.auth.kind;
  const header = input.header ?? (current.auth.kind === "header" ? current.auth.header : "");
  const secret = input.secret.trim();
  if (kind !== "none" && (secret === "" || secret.length > SECRET_MAX)) return { ok: false, error: "Paste the new key." };
  if (kind === "header" && !HEADER_NAME.test(header)) return { ok: false, error: "Header names use letters, digits, and dashes, such as X-Api-Key." };
  const probe = await probeMcp(current.url, headersFor(kind, header, secret));
  if (!probe.ok) return { ok: false, error: probe.error ?? "The server did not accept that key." };
  const auth = await seal(kind, header, secret);
  const updated = await updateDoc<Connector>(key(workspaceId, id), (record) =>
    record === null
      ? null
      : {
          ...record,
          auth,
          check: probe,
          policy: mergePolicy(record.policy, probe.tools, record.reviewed),
          reviewed: (record.reviewed ?? []).filter((tool) => probe.tools.includes(tool)),
          ...bump(record),
        },
  );
  return updated === null ? { ok: false, error: "no such connector" } : { ok: true, connector: updated };
}

export async function removeConnector(workspaceId: string, id: string): Promise<boolean> {
  if ((await getConnector(workspaceId, id)) === null) return false;
  await deleteDoc(key(workspaceId, id));
  return true;
}

/** Reaches the server again with its stored key and records what it offers now. */
export async function recheckConnector(connector: Connector): Promise<Connector | null> {
  const check = await probeMcp(connector.url, await connectorHeaders(connector));
  return updateConnector(connector.workspaceId, connector.id, { check });
}

/** The connector's request headers with its key unsealed. Only for server-side calls. */
export async function connectorHeaders(connector: Connector): Promise<Record<string, string>> {
  if (connector.auth.kind === "none") return {};
  if (connector.auth.kind === "oauth" || connector.auth.kind === "connect") {
    const token = await connectorToken(connector);
    return token === null ? {} : { authorization: `Bearer ${token.token}` };
  }
  const secret = await unseal(connector.auth.sealed);
  return headersFor(connector.auth.kind, connector.auth.kind === "header" ? connector.auth.header : "", secret);
}

function headersFor(kind: ConnectorKeyKind, header: string, secret: string): Record<string, string> {
  if (kind === "bearer") return { authorization: `Bearer ${secret}` };
  if (kind === "header") return { [header]: secret };
  return {};
}

// ─── OAuth the server runs itself ────────────────────────────────────────────

const pendingKey = (state: string) => `oauth-pending/${state}.json`;
const PENDING_MAX_AGE_MS = 15 * 60 * 1000;

interface Pending {
  readonly workspaceId: string;
  readonly connectorId: string;
  /** Empty for a sign-in through Vercel Connect, which keeps its own. */
  readonly verifier: string;
  readonly at: string;
  readonly via?: "connect";
}

/** Where a signing-in browser is sent back to. The same path everywhere, so the registered client stays valid. */
export const OAUTH_CALLBACK_PATH = "/bot/v1/oauth/callback";

/**
 * Starts signing in: registers this app with the server when it has not
 * been, or when the app's address changed, remembers the PKCE verifier under
 * a random state, and returns the consent URL to send the person to.
 */
export async function startOAuth(workspaceId: string, id: string, origin: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const connector = await getConnector(workspaceId, id);
  if (connector === null) return { ok: false, error: "no such connector" };
  if (connector.auth.kind === "connect") {
    const state = randomBytes(24).toString("base64url");
    await writeDoc<Pending>(pendingKey(state), { workspaceId, connectorId: id, verifier: "", at: new Date().toISOString(), via: "connect" });
    try {
      const callback = `${origin.replace(/\/$/, "")}${OAUTH_CALLBACK_PATH}?state=${encodeURIComponent(state)}`;
      return { ok: true, url: await connectSignIn(connector.auth.connector, workspaceId, callback) };
    } catch (error) {
      return { ok: false, error: `Vercel Connect could not start the sign-in: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (connector.auth.kind !== "oauth") return { ok: false, error: "This connector uses a key, not a sign-in." };
  const redirectUri = `${origin.replace(/\/$/, "")}${OAUTH_CALLBACK_PATH}`;
  let client = connector.auth.client;
  if (client === null || client.redirectUri !== redirectUri) {
    try {
      client = await registerClient(connector.auth.metadata, redirectUri);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const registered = client;
    await updateDoc<Connector>(key(workspaceId, id), (current) => (current === null || current.auth.kind !== "oauth" ? null : { ...current, auth: { ...current.auth, client: registered }, ...bump(current) }));
  }
  const pkce = beginPkce(connector.auth.metadata.pkce);
  await writeDoc<Pending>(pendingKey(pkce.state), { workspaceId, connectorId: id, verifier: pkce.verifier, at: new Date().toISOString() });
  return { ok: true, url: authorizeUrl(connector.auth.metadata, client, pkce) };
}

/**
 * Finishes signing in when the server sends the browser back: exchanges the
 * code, seals the tokens on the connector, and reaches the server for its
 * tools. Returns where to send the browser next.
 */
export async function completeOAuth(state: string, code: string | null, failure: string | null): Promise<{ workspaceId: string; connectorId: string; error: string | null } | null> {
  const pending = (await readDoc<Pending>(pendingKey(state)))?.value;
  if (pending === undefined) return null;
  await deleteDoc(pendingKey(state)).catch(() => undefined);
  const { workspaceId, connectorId } = pending;
  const fail = async (error: string) => {
    await updateConnector(workspaceId, connectorId, { check: { ok: false, at: new Date().toISOString(), tools: [], error } });
    return { workspaceId, connectorId, error };
  };
  if (Date.now() - Date.parse(pending.at) > PENDING_MAX_AGE_MS) return fail("The sign-in took too long; try again.");
  if (failure !== null) return fail(`The server said no: ${failure}.`);
  if (pending.via === "connect") {
    // Connect kept the grant; the sign-in worked if it now hands out a token.
    const current = await getConnector(workspaceId, connectorId);
    if (current === null || current.auth.kind !== "connect") return fail("The connector changed while you were signing in.");
    const token = await connectToken(current.auth.connector, workspaceId).catch(() => null);
    if (token === null) return fail("Vercel Connect has no sign-in for this workspace yet; try again.");
    const auth = { ...current.auth, connectedAt: new Date().toISOString() };
    const connected = await updateDoc<Connector>(key(workspaceId, connectorId), (live) => (live === null ? null : { ...live, auth, ...bump(live) }));
    if (connected !== null) await recheckConnector(connected);
    return { workspaceId, connectorId, error: null };
  }
  if (code === null) return fail("The server sent no code back.");
  const connector = await getConnector(workspaceId, connectorId);
  if (connector === null || connector.auth.kind !== "oauth" || connector.auth.client === null) return fail("The connector changed while you were signing in.");
  let tokens: TokenSet;
  try {
    tokens = await exchangeCode(connector.auth.metadata, connector.auth.client, code, pending.verifier);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const auth = { ...connector.auth, sealed: await sealTokens(tokens), connectedAt: new Date().toISOString() };
  const connected = await updateDoc<Connector>(key(workspaceId, connectorId), (current) => (current === null ? null : { ...current, auth, ...bump(current) }));
  if (connected !== null) await recheckConnector(connected);
  return { workspaceId, connectorId, error: null };
}

/** Forgets the sign-in but keeps the connector, so it can be connected again. */
export async function disconnectOAuth(workspaceId: string, id: string): Promise<boolean> {
  const connector = await getConnector(workspaceId, id);
  if (connector?.auth.kind === "connect") {
    // Ends the grant at Connect too, so no Bot can use it; the connector stays to sign in again.
    await connectSignOut(connector.auth.connector, workspaceId).catch(() => undefined);
    const signedOut = await updateDoc<Connector>(key(workspaceId, id), (current) =>
      current === null || current.auth.kind !== "connect"
        ? null
        : {
            ...current,
            auth: { ...current.auth, connectedAt: null },
            check: { ok: false, at: new Date().toISOString(), tools: current.check.tools, error: "Connect to finish setting it up." },
            ...bump(current),
          },
    );
    return signedOut !== null;
  }
  const updated = await updateDoc<Connector>(key(workspaceId, id), (current) =>
    current === null || current.auth.kind !== "oauth"
      ? null
      : {
          ...current,
          auth: { ...current.auth, sealed: null, connectedAt: null },
          check: { ok: false, at: new Date().toISOString(), tools: current.check.tools, error: "Connect to finish setting it up." },
          ...bump(current),
        },
  );
  return updated !== null;
}

/**
 * A live access token for an OAuth connector, refreshed when within five
 * minutes of expiry and the refresh saved. Null when nobody has signed in or
 * the refresh failed, which is when a Bot should ask the person to connect.
 */
export async function connectorToken(connector: Connector, fetcher: typeof fetch = fetch): Promise<{ readonly token: string; readonly expiresAt?: number } | null> {
  if (connector.auth.kind === "connect") return connector.auth.connectedAt === null ? null : connectToken(connector.auth.connector, connector.workspaceId);
  if (connector.auth.kind !== "oauth" || connector.auth.sealed === null || connector.auth.client === null) return null;
  let tokens: TokenSet;
  try {
    tokens = JSON.parse(await unseal(connector.auth.sealed)) as TokenSet;
  } catch {
    return null;
  }
  if (needsRefresh(tokens)) {
    try {
      tokens = await refreshOnce(connector, fetcher);
    } catch {
      // The old token may still work for a few minutes; the next call finds out.
      if (tokens.expiresAt !== null && tokens.expiresAt <= Date.now()) return null;
    }
  }
  return { token: tokens.accessToken, ...(tokens.expiresAt === null ? {} : { expiresAt: tokens.expiresAt }) };
}

/** Refreshes in flight in this process, by connector key: callers due at once share one refresh. */
const refreshing = new Map<string, Promise<TokenSet>>();

/**
 * One refresh for a connector, however many callers ask at once. A provider
 * that rotates refresh tokens refuses (or revokes the grant on) a second use
 * of the same one, so this process refreshes once and shares the answer; it
 * starts from the stored tokens, not the caller's copy, which may be stale;
 * and it saves only over the tokens it refreshed from, so a slower refresh in
 * another runtime never puts older tokens back. Losing that race means
 * adopting the tokens that won.
 */
function refreshOnce(connector: Connector, fetcher: typeof fetch): Promise<TokenSet> {
  const docKey = key(connector.workspaceId, connector.id);
  const running = refreshing.get(docKey);
  if (running !== undefined) return running;
  const attempt = (async () => {
    const stored = (await readDoc<Connector>(docKey))?.value ?? connector;
    if (stored.auth.kind !== "oauth" || stored.auth.sealed === null || stored.auth.client === null) throw new Error("This connector is no longer signed in.");
    const from = stored.auth.sealed;
    const current = JSON.parse(await unseal(from)) as TokenSet;
    if (!needsRefresh(current)) return current;
    const fresh = await refreshTokens(stored.auth.metadata, stored.auth.client, current, fetcher);
    const sealed = await sealTokens(fresh);
    const lost: { sealed: string | null } = { sealed: null };
    await updateDoc<Connector>(docKey, (doc) => {
      if (doc === null || doc.auth.kind !== "oauth") return null;
      if (doc.auth.sealed !== from) {
        lost.sealed = doc.auth.sealed;
        return null;
      }
      return { ...doc, auth: { ...doc.auth, sealed } };
    });
    return lost.sealed === null ? fresh : (JSON.parse(await unseal(lost.sealed)) as TokenSet);
  })().finally(() => refreshing.delete(docKey));
  refreshing.set(docKey, attempt);
  return attempt;
}

function checkUrl(raw: string): string | { error: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { error: "That is not a web address." };
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local && process.env.VERCEL !== "1")) {
    return { error: "Connectors connect over https." };
  }
  url.hash = "";
  return url.toString();
}

/** Lowercase letters, digits, and dashes, starting with a letter: what eve accepts as a connection name. */
function uniqueName(label: string, taken: readonly string[]): string {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^[^a-z]+/, "")
      .replace(/-+$/, "")
      .slice(0, 40) || "connector";
  let name = base;
  for (let n = 2; taken.includes(name); n += 1) name = `${base}-${n}`;
  return name;
}

// ─── Keys at rest ────────────────────────────────────────────────────────────

async function sealingKey(): Promise<Buffer> {
  return createHash("sha256").update(`bot-connectors:${await computerKey()}`).digest();
}

/** Seals an OAuth token set for a connector record. */
export const sealTokens = (tokens: TokenSet): Promise<string> => sealText(JSON.stringify(tokens));

/** Seals any text with the workspace's key; the OAuth token set goes through here. */
async function sealText(text: string): Promise<string> {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await sealingKey(), iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64url")).join(".");
}

async function seal(kind: ConnectorKeyKind, header: string, secret: string): Promise<SealedAuth> {
  if (kind === "none") return { kind };
  if (kind === "oauth" || kind === "connect") throw new Error("Connectors that sign in keep no pasted key.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await sealingKey(), iv);
  const body = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const sealed = [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64url")).join(".");
  return kind === "header" ? { kind, header, sealed } : { kind, sealed };
}

async function unseal(sealed: string): Promise<string> {
  const [iv, tag, body] = sealed.split(".").map((part) => Buffer.from(part, "base64url"));
  if (iv === undefined || tag === undefined || body === undefined) throw new Error("A connector key is damaged; add the connector again.");
  const decipher = createDecipheriv("aes-256-gcm", await sealingKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}

// ─── Reaching an MCP server ──────────────────────────────────────────────────

/**
 * Connects the way a Bot will (Streamable HTTP), asks for the tool list, and
 * hangs up. Enough to prove the address and key work before a Bot relies on them.
 */
export async function probeMcp(url: string, headers: Record<string, string>): Promise<ConnectorCheck> {
  const at = new Date().toISOString();
  try {
    const init = await rpc(url, headers, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "bot-connectors", version: "1" } },
    });
    await rpc(url, headers, { jsonrpc: "2.0", method: "notifications/initialized" }, init.session).catch(() => undefined);
    const listed = await rpc(url, headers, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, init.session);
    const tools = Array.isArray((listed.result as { tools?: unknown })?.tools)
      ? ((listed.result as { tools: { name?: unknown }[] }).tools
          .map((tool) => tool.name)
          .filter((name): name is string => typeof name === "string"))
      : [];
    return { ok: true, at, tools, error: null };
  } catch (error) {
    return { ok: false, at, tools: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/** How long one tool call on a connector's server may take. */
const CALL_TIMEOUT_MS = 60_000;

/**
 * One request to a connector's server, the way eve's connections make it
 * (Streamable HTTP): opens a session with the live record's credentials, asks,
 * and hangs up. For Claude Code and Codex Bots, whose connector tools run
 * outside eve (`engines/connector-calls.ts`); the caller decides first whether
 * the call may go ahead at all. Throws with the server's reason.
 */
export async function connectorRequest(connector: Connector, method: "tools/list" | "tools/call", params: Record<string, unknown>, timeoutMs = CALL_TIMEOUT_MS): Promise<unknown> {
  let headers: Record<string, string>;
  let init: { session: string | null };
  try {
    headers = await connectorHeaders(connector);
    init = await rpc(connector.url, headers, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "bot-connectors", version: "1" } },
    });
  } catch (error) {
    throw new ConnectorRequestError(error instanceof Error ? error.message : String(error), "not_sent");
  }
  await rpc(connector.url, headers, { jsonrpc: "2.0", method: "notifications/initialized" }, init.session).catch(() => undefined);
  try {
    return (await rpc(connector.url, headers, { jsonrpc: "2.0", id: 2, method, params }, init.session, timeoutMs)).result;
  } catch (error) {
    // The server's own error reply proves it did not act; anything else (a timeout, a dropped line, a 5xx) leaves it unknown.
    throw new ConnectorRequestError(error instanceof Error ? error.message : String(error), error instanceof McpErrorReply ? "refused" : "unknown");
  }
}

/** Why a connector request failed, and what that proves: `not_sent` and `refused` mean the server did nothing. */
export class ConnectorRequestError extends Error {
  constructor(
    message: string,
    readonly outcome: "not_sent" | "refused" | "unknown",
  ) {
    super(message);
  }
}

/** The server answered the request with a JSON-RPC error. */
class McpErrorReply extends Error {}

async function rpc(
  url: string,
  headers: Record<string, string>,
  message: { jsonrpc: "2.0"; id?: number; method: string; params?: unknown },
  session?: string | null,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ result: unknown; session: string | null }> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
      ...(session ? { "mcp-session-id": session } : {}),
    },
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const nextSession = response.headers.get("mcp-session-id") ?? session ?? null;
  if (response.status === 401 || response.status === 403) throw new Error("The server turned the key down.");
  if (!response.ok && response.status !== 202) throw new Error(`The server answered ${response.status}.`);
  if (message.id === undefined || response.status === 202) {
    await response.body?.cancel();
    return { result: null, session: nextSession };
  }

  const type = response.headers.get("content-type") ?? "";
  const reply = type.includes("text/event-stream")
    ? await readEvent(response, message.id)
    : ((await response.json()) as { result?: unknown; error?: { message?: string } });
  if (reply?.error) throw new McpErrorReply(reply.error.message ?? "The server reported an error.");
  if (reply === null || !("result" in reply)) throw new Error("The server did not answer like an MCP server.");
  return { result: reply.result, session: nextSession };
}

/** Reads a server-sent event stream until the reply to `id` arrives, then stops listening. */
async function readEvent(
  response: Response,
  id: number,
): Promise<{ result?: unknown; error?: { message?: string } } | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) return null;
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
      let cut: number;
      while ((cut = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, cut).trim();
        buffer = buffer.slice(cut + 1);
        if (!line.startsWith("data:")) continue;
        try {
          const parsed = JSON.parse(line.slice(5).trim()) as { id?: unknown; result?: unknown; error?: { message?: string } };
          if (parsed.id === id) return parsed;
        } catch {
          // Not JSON: keep reading.
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
