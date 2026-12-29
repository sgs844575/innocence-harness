import path from "node:path";
import { legacyTranscriptsRoot, migrateLegacyTranscripts, scanSessionFiles, sessionsRoot } from "./sessionFiles";
import { loadSessionIndex, sessionIndexFile, sessionRecordFromEntry, type SessionRecord } from "./sessionIndexStore";
import { readTranscriptSummary, type TranscriptSummary } from "./sessionMetaRecovery";
import { metaOf, type SessionHeader } from "./sessionTranscriptSnapshot";

interface RestoredSession {
  record: SessionRecord;
  file?: string;
  meta?: SessionHeader;
  retry?: boolean;
}

/** 索引路径只作为暂时无法扫描目录时的提示，且必须与会话编号及存储根一致。 */
function cachedPath(base: string, record: SessionRecord) {
  if (!record.file) return undefined;
  const file = path.resolve(sessionsRoot(base), record.file);
  if (path.basename(file) !== `${record.id}.jsonl`) return undefined;
  return [sessionsRoot(base), legacyTranscriptsRoot(base)].some((root) => {
    const rel = path.relative(root, file);
    return !path.isAbsolute(rel) && !rel.startsWith(".." + path.sep);
  }) ? file : undefined;
}

export function reconcileTranscript(record: SessionRecord, summary: TranscriptSummary) {
  const { meta, activity, mtimeMs, size } = summary;
  if (meta) {
    record.title = meta.title;
    record.createdAt = meta.createdAt;
    record.workspaceRoot = meta.workspaceRoot ?? "";
    if (meta.forkedFrom) record.forkedFrom = { ...meta.forkedFrom };
    else delete record.forkedFrom;
    if (meta.aux) record.aux = true;
    else delete record.aux;
    record.verified = { mtimeMs, size };
  }
  record.updatedAt = Math.max(record.createdAt, record.updatedAt, activity ?? Math.round(mtimeMs));
}

/** 旧索引无核验标记，首次升级时重读一次。之后只扫描新增或更改过的文件。 */
export function restoreSessionRecords(base: string) {
  const migrate = migrateLegacyTranscripts(base, [base]);
  const scanned = scanSessionFiles(base);
  const entries = loadSessionIndex(sessionIndexFile(base));
  const restored = new Map<string, RestoredSession>();
  let dirty = migrate.moved.length > 0;
  for (const entry of entries) {
    if (!entry || typeof entry.id !== "string" || restored.has(entry.id)) continue;
    const record = sessionRecordFromEntry(entry);
    const found = scanned.get(entry.id);
    const file = found?.file ?? cachedPath(base, record);
    if (file) record.file = path.relative(sessionsRoot(base), file);
    const stamp = entry.verified;
    if (found && stamp && found.size !== undefined && found.size === stamp.size &&
        found.mtimeMs === stamp.mtimeMs && record.file === entry.file) {
      record.verified = stamp;
      // 时间与尺寸只允许跳过启动扫描。索引里的头部还需等首次读取原件时确认。
      restored.set(entry.id, { record, file });
      continue;
    }
    restored.set(entry.id, { record, file, retry: Boolean(file) });
  }
  for (const [id, { file, mtimeMs }] of scanned) {
    const prior = restored.get(id);
    if (prior?.record.verified) continue;
    const record = prior?.record ?? sessionRecordFromEntry({
      id, title: "新会话", createdAt: Math.round(mtimeMs), updatedAt: 0,
      file: path.relative(sessionsRoot(base), file), messageCount: 0,
    });
    const summary = readTranscriptSummary(file, id);
    if (summary) {
      reconcileTranscript(record, summary);
      dirty = true;
    } else if (!prior) {
      record.updatedAt = Math.round(mtimeMs) || Date.now();
    }
    restored.set(id, { record, file, meta: summary?.meta && metaOf(record), retry: !summary });
  }
  return { restored, dirty };
}
