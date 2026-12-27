import { useCallback, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { AttachmentDraftDto } from "../../../../shared/ipc";
import type { ComposerDraftOwner, ComposerDraftSnapshot, ComposerDrafts } from "../../state/composerDrafts";

interface Options {
  sessionId?: string;
  composerDrafts?: ComposerDrafts;
  initialDraft: ComposerDraftSnapshot | null;
}

interface Snapshot {
  text: string;
  attachments: readonly AttachmentDraftDto[];
}

function sameSnapshot(left: Snapshot, right: Snapshot): boolean {
  return left.text === right.text && left.attachments.length === right.attachments.length
    && left.attachments.every((attachment, index) => attachment === right.attachments[index]);
}

/** 单个 Composer 生命周期的文本草稿；会话切换由父级 key 触发重挂载。 */
export function useComposerDraft({ sessionId, composerDrafts, initialDraft }: Options) {
  const initialText = initialDraft?.text ?? "";
  const initialAttachments = initialDraft?.attachments ?? [];
  const [value, setValueState] = useState(initialText);
  const [caret, setCaretState] = useState(initialText.length);
  const valueRef = useRef(initialText);
  const caretRef = useRef(initialText.length);
  const editVersionRef = useRef(0);
  const mountedRef = useRef(false);
  const ownerRef = useRef<ComposerDraftOwner | null>(null);
  const storeRef = useRef({ sessionId, composerDrafts });
  storeRef.current = { sessionId, composerDrafts };
  const attachmentsRef = useRef<readonly AttachmentDraftDto[]>(initialAttachments);
  const latestRef = useRef<Snapshot>({ text: initialText, attachments: initialAttachments });
  const persistedRef = useRef<Snapshot>({ text: initialText, attachments: initialAttachments });

  const persist = useCallback((snapshot: Snapshot): void => {
    const store = storeRef.current;
    if (!store.sessionId || !store.composerDrafts) return;
    if (!snapshot.text && snapshot.attachments.length === 0) {
      store.composerDrafts.clear(store.sessionId);
    } else {
      store.composerDrafts.write(store.sessionId, snapshot);
    }
    persistedRef.current = { text: snapshot.text, attachments: [...snapshot.attachments] };
  }, []);

  useLayoutEffect(() => {
    mountedRef.current = true;
    if (storeRef.current.sessionId && storeRef.current.composerDrafts) {
      ownerRef.current = storeRef.current.composerDrafts.acquire(storeRef.current.sessionId);
    }
    return () => {
      mountedRef.current = false;
      const current = latestRef.current;
      // 未发生本地变更时不写回，避免抹掉迟到的发送失败所恢复的较新草稿。
      if (!sameSnapshot(current, persistedRef.current)) persist(current);
    };
  }, [persist]);

  const setValue = useCallback<Dispatch<SetStateAction<string>>>((next) => {
    const resolved = typeof next === "function" ? next(valueRef.current) : next;
    if (resolved === valueRef.current) return;
    editVersionRef.current += 1;
    valueRef.current = resolved;
    latestRef.current = { text: resolved, attachments: attachmentsRef.current };
    setValueState(resolved);
    persist(latestRef.current);
  }, [persist]);

  const setCaret = useCallback<Dispatch<SetStateAction<number>>>((next) => {
    const resolved = typeof next === "function" ? next(caretRef.current) : next;
    caretRef.current = resolved;
    setCaretState(resolved);
  }, []);

  const commit = useCallback((snapshot: Snapshot): void => {
    latestRef.current = snapshot;
    persist(snapshot);
  }, [persist]);

  const setAttachments = useCallback((nextAttachments: readonly AttachmentDraftDto[]): void => {
    editVersionRef.current += 1;
    attachmentsRef.current = nextAttachments;
    commit({ text: valueRef.current, attachments: nextAttachments });
  }, [commit]);

  const currentEditVersion = useCallback(() => editVersionRef.current, []);
  const restoreDraft = useCallback((snapshot: Snapshot, version: number): boolean => {
    if (!mountedRef.current || version !== editVersionRef.current) return false;
    editVersionRef.current += 1;
    valueRef.current = snapshot.text;
    latestRef.current = { text: snapshot.text, attachments: snapshot.attachments };
    attachmentsRef.current = snapshot.attachments;
    caretRef.current = snapshot.text.length;
    setValueState(snapshot.text);
    setCaretState(snapshot.text.length);
    return true;
  }, []);
  return {
    value, caret, setValue, setCaret, setAttachments, currentEditVersion, restoreDraft, mountedRef,
    owner: () => ownerRef.current,
  };
}
