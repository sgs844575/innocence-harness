import { useEffect, useRef, useState } from "react";
import type { DataRootMigrationApi, DataRootPreview } from "../../../../../shared/dataRootMigration";
import { DataRootDialog, type RootState } from "./DataRootDialog";

type Confirmation = { parent: string; preview: Extract<DataRootPreview, { ok: true }> };

export function useDataRootMigration(client: DataRootMigrationApi | undefined, root: string | null, t: (key: string) => string) {
  const [state, show] = useState<RootState>();
  const generation = useRef(0);
  const selected = useRef<string | null>(null);
  const ticket = useRef<Confirmation | undefined>(undefined);
  const picking = useRef(false);
  const committing = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!client) { show(undefined); return; }
    const off = client.onDataRootCopying?.((token) => {
      if (committing.current && ticket.current?.preview.token === token) {
        show((current) => current && { ...current, phase: "copying" });
      }
    });
    return () => {
      generation.current++;
      off?.();
      if (!committing.current && selected.current) void client.cancelDataRootPreview?.().catch(() => undefined);
      selected.current = null;
      ticket.current = undefined;
      picking.current = false;
    };
  }, [client]);

  function close() {
    if (committing.current) return;
    generation.current++;
    picking.current = false;
    selected.current = null;
    ticket.current = undefined;
    show(undefined);
    void client?.cancelDataRootPreview?.().catch(() => undefined);
  }
  async function confirm() {
    const current = ticket.current;
    if (!client || !current || committing.current || picking.current) return;
    committing.current = true;
    const id = ++generation.current;
    const { target, current: from, token } = current.preview;
    const paths = { current: from, target };
    show({ ...paths, phase: "verifying" });
    const result = await client.setDataRoot(current.parent, token).catch(() => ({ ok: false, error: "unclear" } as const));
    committing.current = result.ok;
    if (generation.current !== id) return;
    ticket.current = undefined;
    show(result.ok ? { ...paths, phase: "success" } : { ...paths, phase: "error", error: result.error });
  }
  async function inspect(parent: string, recheck = false) {
    if (!client || committing.current) return;
    const id = ++generation.current;
    selected.current = parent;
    ticket.current = undefined;
    show({ phase: "checking", current: root ?? "", target: "" });
    const result = await client.previewDataRoot(parent).catch(() => null);
    if (generation.current !== id) return;
    if (!result || !result.ok) {
      show({ phase: "error", current: result?.current ?? root ?? "", target: result?.target ?? "", error: result?.error ?? "unknown" });
      return;
    }
    ticket.current = { parent, preview: result };
    if (result.existing || recheck) show({ phase: "review", current: result.current, target: result.target, additional: result.additional });
    else await confirm();
  }
  async function pick() {
    if (!client || picking.current || committing.current) return;
    if (!state) opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    picking.current = true;
    const id = ++generation.current;
    ticket.current = undefined;
    const parent = await client.pickDirectory().catch(() => null);
    if (id !== generation.current) return;
    picking.current = false;
    if (!parent) { close(); return; }
    await inspect(parent);
  }
  return {
    pick,
    dialog: state && client && <DataRootDialog state={state} t={t} close={close} another={pick} confirm={confirm}
      retry={() => { if (selected.current) void inspect(selected.current, true); }} opener={opener.current} />,
  };
}
