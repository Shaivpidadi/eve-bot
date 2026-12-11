"use client";

import { KeyRoundIcon, PlusIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { api, errorMessage, isRecord, SignedOutError } from "./api";
import { shortWhen } from "./format";
import { macAppCode } from "./mac-app-code";
import { Faint, PageBody, PageNote } from "./usage-page";

/**
 * Settings → API clients (docs/http.md): programs that call this workspace's
 * API with short-lived tokens. A client's secret is shown once, here, at
 * creation; the owner can also rotate the deployment's signing key.
 */

const SCOPES = [
  ["rooms:read", "Read threads"],
  ["rooms:write", "Talk in threads"],
  ["team:read", "See the team"],
  ["team:write", "Hire and edit Bots, memory"],
  ["jobs:write", "Change and cancel jobs"],
  ["connectors:write", "Manage connectors"],
  ["hands:mac", "Be my Mac (the companion, docs/mac.md)"],
  ["charms:write", "Set up and pair charms (the Mac app)"],
] as const;

/** A Mac whose companion signed in with one of these clients (docs/mac.md). */
interface Mac {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  readonly seenAt: string;
}

interface Client {
  readonly id: string;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly createdAt: string;
  readonly disabled: boolean;
}

export function ApiClientsSection({ owner }: { readonly owner: boolean }) {
  const [clients, setClients] = useState<readonly Client[] | null>(null);
  const [macs, setMacs] = useState<readonly Mac[]>([]);
  const [macNotice, setMacNotice] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<readonly string[]>(["rooms:read", "rooms:write"]);
  const [secret, setSecret] = useState<{ readonly id: string; readonly secret: string; readonly code?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const call = useCallback(async (path: string, method: string, body?: unknown, fallback = "Could not reach the server.") => {
    setBusy(true);
    setError(null);
    try {
      const response = await api(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const answer: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setError(isRecord(answer) && typeof answer.error === "string" ? answer.error : await errorMessage(response, fallback));
        return null;
      }
      return answer;
    } catch (caught) {
      if (!(caught instanceof SignedOutError)) setError(fallback);
      return null;
    } finally {
      setBusy(false);
    }
  }, []);

  const load = useCallback(async () => {
    const answer = await call("/bot/v1/auth/clients", "GET", undefined, "Could not load API clients.");
    if (isRecord(answer) && Array.isArray(answer.clients)) setClients(answer.clients as Client[]);
    const paired = await call("/bot/v1/hands/macs", "GET", undefined, "Could not load the paired Macs.");
    if (isRecord(paired) && Array.isArray(paired.macs)) setMacs(paired.macs as Mac[]);
    if (isRecord(paired)) setMacNotice(typeof paired.notice === "string" ? paired.notice : null);
  }, [call]);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    setNote(null);
    const answer = await call("/bot/v1/auth/clients", "POST", { name, scopes }, "Could not make the client.");
    if (!isRecord(answer) || !isRecord(answer.client) || typeof answer.secret !== "string") return;
    setSecret({ id: String(answer.client.id), secret: answer.secret });
    setName("");
    await load();
  };

  // eve's Mac app sets charms up over Bluetooth and pairs them: a charms:write client, handed over as one code.
  const connectMac = async () => {
    setNote(null);
    const answer = await call("/bot/v1/auth/clients", "POST", { name: "eve Mac app", scopes: ["charms:write"] }, "Could not make the Mac app's client.");
    if (!isRecord(answer) || !isRecord(answer.client) || typeof answer.secret !== "string") return;
    const id = String(answer.client.id);
    setSecret({ id, secret: answer.secret, code: macAppCode(window.location.origin, id, answer.secret) });
    await load();
  };

  const disable = async (id: string) => {
    setNote(null);
    if ((await call(`/bot/v1/auth/clients/${encodeURIComponent(id)}`, "DELETE")) !== null) await load();
  };

  const rotate = async () => {
    if ((await call("/bot/v1/auth/keys/rotate", "POST", {}, "Could not rotate the key.")) !== null) setNote("Rotated. Tokens already issued keep working until they expire.");
  };

  const toggle = (scope: string) => setScopes((current) => (current.includes(scope) ? current.filter((s) => s !== scope) : [...current, scope]));

  return (
    <PageBody className="max-w-[760px]">
      <PageNote>Programs that call this workspace&apos;s API get a client of their own. They trade its secret for a token that lasts five minutes and opens only what you tick here.</PageNote>
      {error === null ? null : <p className="m-0 text-xs text-destructive">{error}</p>}
      {note === null ? null : <p className="m-0 text-xs text-brand">{note}</p>}
      {secret === null ? null : (
        <div className="flex flex-col gap-1 rounded-[14px] border border-brand/40 bg-card px-4 py-3 text-[13px]">
          <b className="font-medium">Copy the secret now; it is not shown again.</b>
          {secret.code === undefined ? null : (
            <>
              <span className="text-xs text-muted-foreground">Paste this into eve on your Mac</span>
              <code className="break-all text-[12.5px]">{secret.code}</code>
              <Button size="sm" variant="secondary" className="self-start" onClick={() => void navigator.clipboard.writeText(secret.code ?? "").then(() => setNote("Copied. Paste it into eve on your Mac."))}>
                Copy for the Mac app
              </Button>
            </>
          )}
          <span className="text-xs text-muted-foreground">Client id</span>
          <code className="break-all text-[12.5px]">{secret.id}</code>
          <span className="text-xs text-muted-foreground">Secret</span>
          <code className="break-all text-[12.5px]">{secret.secret}</code>
          <Button size="sm" variant="ghost" className="self-start" onClick={() => setSecret(null)}>
            Done
          </Button>
        </div>
      )}
      <Button size="sm" variant="secondary" className="self-start" disabled={busy} onClick={() => void connectMac()}>
        <PlusIcon /> Connect the Mac app
      </Button>
      <form
        className="flex flex-col gap-3 rounded-[14px] border border-input bg-card px-4 py-3 text-[13px]"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="What will use it, e.g. CI deploys" aria-label="Client name" maxLength={80} />
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {SCOPES.map(([scope, label]) => (
            <label key={scope} className="flex items-center gap-1.5 text-xs">
              <input type="checkbox" checked={scopes.includes(scope)} onChange={() => toggle(scope)} /> {label}
            </label>
          ))}
        </div>
        {macNotice !== null && (scopes.includes("hands:mac") || macs.length > 0) ? <p className="m-0 text-xs text-destructive">{macNotice}</p> : null}
        <Button type="submit" size="sm" className="self-start" disabled={busy || name.trim() === "" || scopes.length === 0}>
          <PlusIcon /> Make a client
        </Button>
      </form>
      {clients === null || clients.length === 0 ? null : (
        <div className="flex flex-col divide-y divide-border overflow-hidden rounded-[14px] border border-input bg-card text-[13px]">
          {clients.map((client) => (
            <div key={client.id} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <b className="font-medium">
                  <KeyRoundIcon className="mr-1 inline size-3.5" />
                  {client.name}
                  {client.disabled ? <span className="ml-2 text-xs font-normal text-muted-foreground">disabled</span> : null}
                </b>
                <span className="break-all text-xs text-muted-foreground">
                  {client.id} · {client.scopes.join(", ")} · made {shortWhen(client.createdAt)}
                </span>
                {macs
                  .filter((mac) => mac.id === client.id)
                  .map((mac) => (
                    <span key={mac.id} className="text-xs text-muted-foreground">
                      Mac “{mac.name}” · {client.disabled ? "disconnected" : mac.online ? "online" : `offline, seen ${shortWhen(mac.seenAt)}`}
                    </span>
                  ))}
              </div>
              {client.disabled ? null : (
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void disable(client.id)}>
                  {macs.some((mac) => mac.id === client.id) ? "Disconnect Mac" : "Disable"}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
      {owner ? (
        <div className="flex items-center gap-3">
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void rotate()}>
            <RefreshCwIcon /> Rotate the signing key
          </Button>
          <Faint>For every workspace on this deployment. Nobody is signed out.</Faint>
        </div>
      ) : null}
    </PageBody>
  );
}
