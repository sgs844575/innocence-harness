import type { AttachmentDraftDto } from "../../../shared/ipc";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "@innocenceharness/attachment-runtime";

export interface ComposerDraftSnapshot {
  text: string;
  attachments: readonly AttachmentDraftDto[];
}

export type ComposerDraftImportResult = "appended" | "stale" | "too-many";

export interface ComposerDraftOwner {
  isActive(): boolean;
  /** 在乐观清空后调用；捕获本次发送的恢复权限。 */
  beginSend(): (draft: ComposerDraftSnapshot) => boolean;
  /** 在导入前调用；清空、裁剪或重新打开会话后失效。 */
  beginImport(): (attachment: AttachmentDraftDto) => ComposerDraftImportResult;
}

export interface ComposerDrafts {
  read(sessionId: string): ComposerDraftSnapshot | null;
  write(sessionId: string, draft: ComposerDraftSnapshot): void;
  clear(sessionId: string): void;
  prune(liveSessionIds: ReadonlySet<string>): void;
  /** 返回本次挂载的写入凭证；清理或重新打开会话后旧凭证失效。 */
  acquire(sessionId: string): ComposerDraftOwner;
}

interface Ownership {
  revision: number;
  clearRevision: number;
  sendRevision: number;
}

/** 按会话保存未发送文本与已就绪附件；生命周期由 App 所有。 */
export function createComposerDrafts(): ComposerDrafts {
  const drafts = new Map<string, ComposerDraftSnapshot>();
  const ownership = new Map<string, Ownership>();
  return {
    read: (sessionId) => drafts.get(sessionId) ?? null,
    write: (sessionId, draft) => {
      drafts.set(sessionId, { text: draft.text, attachments: [...draft.attachments] });
      const owner = ownership.get(sessionId);
      if (owner) owner.revision += 1;
    },
    clear: (sessionId) => {
      const hadDraft = drafts.delete(sessionId);
      const owner = ownership.get(sessionId);
      if (owner) {
        if (hadDraft) owner.revision += 1;
        owner.clearRevision += 1;
      }
    },
    prune: (liveSessionIds) => {
      for (const sessionId of drafts.keys()) {
        if (!liveSessionIds.has(sessionId)) drafts.delete(sessionId);
      }
      for (const sessionId of ownership.keys()) {
        if (!liveSessionIds.has(sessionId)) ownership.delete(sessionId);
      }
    },
    acquire: (sessionId) => {
      const owner: Ownership = { revision: 0, clearRevision: 0, sendRevision: 0 };
      ownership.set(sessionId, owner);
      const isActive = () => ownership.get(sessionId) === owner;
      return {
        isActive,
        beginSend: () => {
          const revision = owner.revision;
          const clearRevision = owner.clearRevision;
          const sendRevision = ++owner.sendRevision;
          return (draft) => {
            if (!isActive() || owner.revision !== revision
              || owner.clearRevision !== clearRevision || owner.sendRevision !== sendRevision
              || drafts.has(sessionId)) return false;
            drafts.set(sessionId, { text: draft.text, attachments: [...draft.attachments] });
            owner.revision += 1;
            return true;
          };
        },
        beginImport: () => {
          const clearRevision = owner.clearRevision;
          return (attachment) => {
            if (!isActive() || owner.clearRevision !== clearRevision) return "stale";
            const current = drafts.get(sessionId);
            const attachments = current?.attachments ?? [];
            if (attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) return "too-many";
            drafts.set(sessionId, {
              text: current?.text ?? "",
              attachments: [...attachments, attachment],
            });
            owner.revision += 1;
            return "appended";
          };
        },
      };
    },
  };
}
