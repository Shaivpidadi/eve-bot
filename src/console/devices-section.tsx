"use client";

import { RadioIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { api, errorMessage, isRecord, SignedOutError } from "./api";
import { shortWhen } from "./format";
import { Faint, PageBody, PageNote } from "./usage-page";

/**
 * Settings → Devices (docs/plan/charm.md, C2.3): pair a charm by typing the
 * code on its screen, rename it, or revoke it. A revoked charm stops at once
 * and shows a new code at its next start.
 */
interface Device {
  readonly id: string;
  readonly name: string;
  readonly deviceId: string;
  readonly createdAt: string;
  readonly revoked: boolean;
}

export function DevicesSection() {
  const [devices, setDevices] = useState<readonly Device[] | null>(null);
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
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
    const answer = await call("/bot/v1/charm/devices", "GET", undefined, "Could not load devices.");
    if (isRecord(answer) && Array.isArray(answer.devices)) setDevices(answer.devices as Device[]);
  }, [call]);

  useEffect(() => {
    void load();
  }, [load]);

  const pair = async () => {
    setNote(null);
    const answer = await call("/bot/v1/charm/devices", "POST", { code, name }, "Could not pair it.");
    if (!isRecord(answer) || !isRecord(answer.device)) return;
    setNote(`Paired ${String(answer.device.name)}. It connects within a few seconds; if not, restart it.`);
    setCode("");
    setName("");
    await load();
  };

  const revoke = async (id: string) => {
    setNote(null);
    if ((await call(`/bot/v1/charm/devices/${encodeURIComponent(id)}`, "DELETE")) !== null) await load();
  };

  const live = (devices ?? []).filter((device) => !device.revoked);
  return (
    <PageBody className="max-w-[760px]">
      <PageNote>A charm shows a six-digit code the first time it starts. Type it here and it talks to this workspace&apos;s HQ. Point the charm at this server&apos;s address followed by /bot/v1/charm/ota.</PageNote>
      {error === null ? null : <p className="m-0 text-xs text-destructive">{error}</p>}
      {note === null ? null : <p className="m-0 text-xs text-brand">{note}</p>}
      <form
        className="flex flex-col gap-3 rounded-[14px] border border-input bg-card px-4 py-3 text-[13px] sm:flex-row sm:items-center"
        onSubmit={(event) => {
          event.preventDefault();
          void pair();
        }}
      >
        <Input value={code} onChange={(event) => setCode(event.target.value)} placeholder="6-digit code" aria-label="Pairing code" inputMode="numeric" maxLength={7} className="sm:w-40" />
        <Input value={name} onChange={(event) => setName(event.target.value)} placeholder="Name, e.g. Keychain" aria-label="Device name" maxLength={60} />
        <Button type="submit" size="sm" disabled={busy || code.replace(/\D/g, "").length !== 6}>
          Pair
        </Button>
      </form>
      {live.length === 0 ? null : (
        <div className="flex flex-col divide-y divide-border overflow-hidden rounded-[14px] border border-input bg-card text-[13px]">
          {live.map((device) => (
            <div key={device.id} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <b className="font-medium">
                  <RadioIcon className="mr-1 inline size-3.5" />
                  {device.name}
                </b>
                <span className="break-all text-xs text-muted-foreground">
                  {device.deviceId} · paired {shortWhen(device.createdAt)}
                </span>
              </div>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void revoke(device.id)}>
                Revoke
              </Button>
            </div>
          ))}
        </div>
      )}
      <Faint>Revoking stops the charm at once; it shows a new code the next time it starts.</Faint>
    </PageBody>
  );
}
