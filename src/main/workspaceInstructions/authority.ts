import fs from "node:fs";
import type { Session } from "../../shared/ipc";
import { readSessionMetaForRebuild } from "../sessionMetaRecovery";

/** 索引中的工作区和创建时间只能用于选择。仅从选中会话原件核实，不水合、修复或重写。 */
export function createInstructionAuthority(fileFor: (sessionId: string) => string | null) {
  const cache = new WeakMap<Session, { identity: string; stamp: string }>();
  function stamp(file: string) {
    const info = fs.lstatSync(file, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n) return;
    return [file, info.dev, info.ino, info.birthtimeNs, info.size, info.mtimeNs, info.ctimeNs].join("|");
  }
  const identity = (session: Pick<Session, "id" | "createdAt" | "workspaceRoot" | "forkedFrom" | "aux">) =>
    JSON.stringify([session.id, session.createdAt, session.workspaceRoot ?? "", session.forkedFrom?.sessionId,
      session.forkedFrom?.messageId, !!session.aux]);
  return (session: Session) => {
    try {
      const file = fileFor(session.id);
      if (!file) return false;
      const key = identity(session);
      const start = stamp(file);
      if (!start) return false;
      const known = cache.get(session);
      if (known?.stamp === start) return known.identity === key;
      const actual = readSessionMetaForRebuild(file, session.id);
      if (!actual || identity(actual) !== key || stamp(file) !== start) return false;
      cache.set(session, { identity: key, stamp: start });
      return true;
    } catch { return false; }
  };
}
