import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AutomationCandidate } from "../../../../../shared/automationIpc";
import { api } from "../../../lib/ipc";
import { hasCandidate, supportsGeneration } from "./automationDraft";

function abort(id: string | undefined) {
  if (!id) return;
  try { void api.cancelAutomationCandidate(id).catch(() => undefined); }
  catch { /* 断开的桥不阻塞退出。迟到回执仍会按编号丢弃。 */ }
}

export function useDraftGeneration(open: boolean) {
  const [prompt, setPrompt] = useState("");
  const [generationError, setError] = useState("");
  const [generating, setGenerating] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const pending = useRef<string | undefined>(undefined);

  useLayoutEffect(() => () => {
    const id = pending.current;
    pending.current = undefined;
    abort(id);
  }, []);

  useEffect(() => {
    if (!open) return;
    let current = true;
    setUnsupported(false);
    void (async () => {
      try {
        const settings = await api.getHarnessSettings();
        if (current && settings) setUnsupported(!supportsGeneration(settings));
      } catch { /* 旧桥或未知能力交给宿主判定。 */ }
    })();
    return () => { current = false; };
  }, [open]);

  function cancel() {
    const id = pending.current;
    pending.current = undefined;
    setGenerating(false);
    setError("");
    abort(id);
  }

  async function make(accept: (value: AutomationCandidate) => void) {
    if (!open || pending.current || unsupported) return;
    if (!prompt.trim()) {
      setError("noRequest");
      document.querySelector<HTMLElement>('[data-editor-field="request"]')?.focus();
      return;
    }
    const id = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-");
    pending.current = id;
    setGenerating(true);
    setError("");
    try {
      const candidate = await api.generateAutomationCandidate(prompt, id);
      if (pending.current !== id) return;
      if (hasCandidate(candidate)) accept(candidate);
      else setError("generateError");
    } catch {
      if (pending.current === id) setError("generateError");
    } finally {
      if (pending.current === id) {
        pending.current = undefined;
        setGenerating(false);
      }
    }
  }

  function describe(value: string) {
    if (pending.current) return;
    setPrompt(value);
    setError("");
  }

  return { prompt, generationError, unsupported, generating, describe, cancel, make };
}
