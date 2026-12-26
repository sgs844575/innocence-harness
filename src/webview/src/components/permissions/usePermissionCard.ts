import { useCallback, useRef, useState } from "react";
import type {
  ChatPermissionEvent,
  PermissionChoice,
  PermissionResponseOptions,
  PermissionResult,
  PermissionRulesApi,
  PermissionRuleKind,
  PermissionRulePreview,
} from "../../../../shared/ipc";
import { api as ipcApi, hasBridge } from "../../lib/ipc";
import type { RulePreviewState } from "./RulePreview";

interface CardStateOptions {
  request: ChatPermissionEvent;
  api?: PermissionRulesApi;
  note?: string;
  onNoteChange?: (note: string) => void;
  denialOpen?: boolean;
  onDenialOpenChange?: (open: boolean) => void;
  onRespond: (requestId: string, choice: PermissionChoice, options?: PermissionResponseOptions) => void | Promise<void | PermissionResult>;
}

export function usePermissionCard({ request, api, note, onNoteChange, denialOpen, onDenialOpenChange, onRespond }: CardStateOptions) {
  const requestKey = request.requestId;
  const stateKey = `${request.sessionId}:${request.requestId}`;
  const keyRef = useRef(stateKey);
  const port = api ?? (hasBridge() ? ipcApi : undefined);
  const [localNote, setLocalNote] = useState("");
  const [localDenialOpen, setLocalDenialOpen] = useState(false);
  const [view, setView] = useState<"request" | "preview" | "rules">("request");
  const [preview, setPreview] = useState<RulePreviewState>({ status: "idle" });
  const [previewKind, setPreviewKind] = useState<PermissionRuleKind | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [canceledPreview, setCanceledPreview] = useState(false);
  const [saveFailureCode, setSaveFailureCode] = useState<"writeFailed" | "stale" | "expired" | null>(null);
  const savingRef = useRef(false);
  const previewSequence = useRef(0);
  const requestSequence = useRef(0);
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null);
  const rulesTriggerRef = useRef<HTMLButtonElement | null>(null);
  const noteRef = useRef(note ?? "");

  if (keyRef.current !== stateKey) {
    keyRef.current = stateKey;
    previewSequence.current += 1;
    requestSequence.current += 1;
    savingRef.current = false;
    setLocalNote("");
    setLocalDenialOpen(false);
    setView("request");
    setPreviewKind(null);
    setSaving(false);
    setSaveFailed(false);
    setSaveFailureCode(null);
    setCanceledPreview(false);
  }

  const noteValue = note ?? localNote;
  noteRef.current = noteValue;
  const denialOpenValue = denialOpen ?? localDenialOpen;

  const setNote = useCallback((next: string) => {
    if (note === undefined) setLocalNote(next);
    onNoteChange?.(next);
  }, [note, onNoteChange]);

  const setDenialOpen = useCallback((open: boolean) => {
    if (denialOpen === undefined) setLocalDenialOpen(open);
    onDenialOpenChange?.(open);
  }, [denialOpen, onDenialOpenChange]);

  const current = () => keyRef.current === stateKey;

  const chooseKind = async (kind: PermissionRuleKind) => {
    if (savingRef.current || !current()) return;
    const sequence = ++previewSequence.current;
    setPreviewKind(kind);
    setPreview({ status: "loading" });
    setSaveFailed(false);
    if (!port) {
      if (current() && sequence === previewSequence.current) setPreview({ status: "failed", code: "noWorkspace" });
      return;
    }
    try {
      const result: PermissionRulePreview = await port.previewPermissionRule(requestKey, kind);
      if (!current() || sequence !== previewSequence.current) return;
      if (result.ok) {
        if (result.kind !== kind) {
          setPreview({ status: "failed", code: "invalid" });
          return;
        }
        setPreview({ status: "ready", data: { ...result, kind } });
      } else {
        setPreview({ status: "failed", code: result.reasonCode });
      }
    } catch {
      if (!current() || sequence !== previewSequence.current) return;
      setPreview({ status: "failed", code: "readFailed" });
    }
  };

  const respond = async (choice: PermissionChoice, options?: PermissionResponseOptions): Promise<boolean | undefined> => {
    if (savingRef.current || !current()) return undefined;
    const requestSequenceAtStart = requestSequence.current;
    const stateKeyAtStart = keyRef.current;
    savingRef.current = true;
    setSaving(true);
    setSaveFailed(false);
    setSaveFailureCode(null);
    const finish = () => {
      savingRef.current = false;
      if (current() && stateKeyAtStart === keyRef.current && requestSequenceAtStart === requestSequence.current) setSaving(false);
    };
    try {
      const result = options === undefined
        ? await onRespond(requestKey, choice)
        : await onRespond(requestKey, choice, options);
      if (result && !result.ok && current() && stateKeyAtStart === keyRef.current && requestSequenceAtStart === requestSequence.current) {
        setSaveFailed(true);
        setSaveFailureCode(result.reasonCode === "stale" || result.reasonCode === "expired" ? result.reasonCode : "writeFailed");
      }
    } catch {
      if (current() && stateKeyAtStart === keyRef.current && requestSequenceAtStart === requestSequence.current) {
        setSaveFailed(true);
        setSaveFailureCode("writeFailed");
      }
    } finally {
      finish();
    }
    return true;
  };

  const cancelPreview = () => {
    if (savingRef.current || !current()) return;
    previewSequence.current += 1;
    setPreview({ status: "idle" });
    setPreviewKind(null);
    setSaveFailed(false);
    setSaveFailureCode(null);
    setCanceledPreview(true);
    setView("request");
  };

  const reloadPreview = () => {
    if (!previewKind || savingRef.current) return;
    void chooseKind(previewKind);
  };

  const closeRules = () => {
    setView("request");
  };

  return {
    requestKey,
    port,
    noteValue,
    denialOpenValue,
    setNote,
    setDenialOpen,
    view,
    setView,
    preview,
    previewKind,
    saving,
    saveFailed,
    saveFailureCode,
    canceledPreview,
    setCanceledPreview,
    chooseKind,
    reloadPreview,
    cancelPreview,
    closeRules,
    respond,
    previewTriggerRef,
    rulesTriggerRef,
    noteRef,
  };
}
