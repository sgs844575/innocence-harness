import path from "node:path";
import {
  assertAutomationProgress, parseStoredCandidate, type AutomationDefinition, type AutomationRun, type AutomationStore,
} from "@innocenceharness/harness-automation";
import { automationOwned } from "./automationOwnership";
import {
  automationDirectoryAvailable, AutomationPublicationUnknown, MAX_AUTOMATION_BYTES, openAutomationFile, replaceAutomationFile,
} from "./automationStoreFile";

export type AutomationDocument =
  | { version: 1; definitions: AutomationDefinition[] }
  | { version: 2; revision: number; definitions: AutomationDefinition[] };

export interface AutomationStoreOptions {
  /** 仅由启动中的宿主指定。普通打开不推断其他实例的在途状态。 */
  recoverInterrupted?: boolean;
}

const progressFields = ["target", "independent", "maxRuns", "runCount", "history"] as const;
const knownFields = new Set([
  "id", "name", "candidate", "targetSessionId", "loop", "enabled", "createdAt", "updatedAt", ...progressFields,
]);

function hasProgress(item: AutomationDefinition) {
  return progressFields.some((key) => item[key] !== undefined);
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid automation document");
}

function validate(document: AutomationDocument): AutomationDocument {
  check(document && (document.version === 1 || document.version === 2) && Array.isArray(document.definitions));
  if (document.version === 2) check(Number.isSafeInteger(document.revision) && document.revision > 0);
  else check(!Object.hasOwn(document, "revision"));
  const ids = new Set<string>();
  const runs = new Set<string>();
  for (const item of document.definitions) {
    check(typeof item?.id === "string" && item.id && item.id === item.id.trim() && !ids.has(item.id));
    ids.add(item.id);
    check(typeof item.name === "string" && item.name.trim() && typeof item.enabled === "boolean");
    check(item.targetSessionId === undefined ||
      (typeof item.targetSessionId === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(item.targetSessionId)));
    check(item.loop === undefined || (typeof item.loop?.loopFile === "string" && item.loop.loopFile.trim()));
    check(parseStoredCandidate(item.candidate));
    check(document.version === 2 || !hasProgress(item));
    assertAutomationProgress(item);
    for (const run of item.history ?? []) {
      check(!runs.has(run.id));
      runs.add(run.id);
    }
  }
  // 校验器只用于核实结构，保留旧表达式、循环和旧版本的扩展字段。
  return document;
}

export function decodeAutomationDocument(text: string): AutomationDocument {
  try {
    check(Buffer.byteLength(text) <= MAX_AUTOMATION_BYTES);
    return validate(JSON.parse(text));
  } catch {
    throw new Error("Could not read automations");
  }
}

/** 每个排队项还要经过开始和结束两次发布。其他定义的编辑不能耗尽这些字节和修订号。 */
function checkCapacity(document: AutomationDocument, bytes: number) {
  check(bytes <= MAX_AUTOMATION_BYTES);
  if (document.version === 1) return;
  const width = String(Number.MAX_SAFE_INTEGER).length;
  let writes = 0;
  let extra = 0;
  for (const definition of document.definitions) {
    let starts = 0;
    for (const run of definition.history ?? []) {
      if (run.status !== "reserved" && run.status !== "running") continue;
      if (run.status === "reserved") {
        starts++;
        writes++;
        extra += ',"startedAt":'.length + width;
      }
      writes++;
      extra += ',"endedAt":'.length + width + "interrupted".length - run.status.length;
    }
    if (starts) {
      const count = (definition.runCount ?? 0) + starts;
      check(Number.isSafeInteger(count));
      extra += String(count).length +
        (definition.runCount === undefined ? ',"runCount":'.length : -String(definition.runCount).length);
    }
  }
  const revision = document.revision + writes;
  check(Number.isSafeInteger(revision));
  extra += String(revision).length - String(document.revision).length;
  check(bytes + extra <= MAX_AUTOMATION_BYTES);
}

function replaceEntry(previous: AutomationDefinition | undefined, entry: AutomationDefinition): AutomationDefinition {
  if (!previous) return entry;
  check(entry.createdAt === previous.createdAt && entry.updatedAt >= previous.updatedAt);
  check((entry.runCount ?? 0) >= (previous.runCount ?? 0));
  const extensions = Object.entries(previous).filter(([key]) => !knownFields.has(key));
  return { ...Object.fromEntries(extensions), ...entry };
}

function nextDocument(current: AutomationDocument, definitions: AutomationDefinition[]): AutomationDocument {
  if (current.version === 1 && !definitions.some(hasProgress)) return { ...current, definitions };
  return { ...current, version: 2, revision: current.version === 2 ? current.revision + 1 : 1, definitions };
}

function finishInterrupted(run: AutomationRun, now: number): AutomationRun {
  if (run.status !== "reserved" && run.status !== "running") return run;
  return {
    ...run, status: run.status === "reserved" ? "interrupted" : "unknown",
    endedAt: Math.max(now, run.startedAt ?? run.reservedAt),
  };
}

function openStore(file: string, options: AutomationStoreOptions): AutomationStore {
  let writable = automationOwned(file);
  function current() {
    if (writable && !automationOwned(file)) writable = false;
    return writable;
  }
  const { text, version } = openAutomationFile(file);
  let disk = version;
  let document: AutomationDocument = text === undefined
    ? { version: 1, definitions: [] }
    : decodeAutomationDocument(text);

  // 整份定义和进度共用同一次发布。磁盘版本与内存列表只在替换确认后前移。
  function persist(definitions: AutomationDefinition[]): void {
    check(current());
    const next = validate(nextDocument(document, definitions));
    const serialized = JSON.stringify(next);
    checkCapacity(next, Buffer.byteLength(serialized));
    try {
      disk = replaceAutomationFile(file, disk, serialized, current);
    } catch (error) {
      if (error instanceof AutomationPublicationUnknown) writable = false;
      throw error;
    }
    document = next;
  }

  if (options.recoverInterrupted === true && current()) {
    const now = Date.now();
    let changed = false;
    const definitions = document.definitions.map((definition) => {
      if (!definition.history?.some((run) => run.status === "reserved" || run.status === "running")) return definition;
      changed = true;
      return { ...definition, history: definition.history.map((run) => finishInterrupted(run, now)) };
    });
    if (changed) persist(definitions);
  }

  return {
    list() {
      try {
        // 原目录暂时不可达时仍能查看最后一次确认的内存值。启动和修改始终要重新核验授权。
        const owned = writable && (!automationDirectoryAvailable(file) || current());
        return document.definitions.map((item) => structuredClone(owned ? item : { ...item, enabled: false }));
      } catch {
        throw new Error("Could not read automations");
      }
    },
    save(definition) {
      try {
        const entry = structuredClone(definition);
        const next = document.definitions.slice();
        const index = next.findIndex((item) => item.id === entry.id);
        next[index < 0 ? next.length : index] = replaceEntry(next[index], entry);
        persist(next);
      } catch {
        throw new Error("Could not save automations");
      }
    },
    remove(id) {
      try {
        check(current());
        const index = document.definitions.findIndex((definition) => definition.id === id);
        if (index < 0) return false;
        const next = document.definitions.slice();
        next.splice(index, 1);
        persist(next);
        return true;
      } catch {
        throw new Error("Could not save automations");
      }
    },
  };
}

export function createAutomationStore(file: string, options: AutomationStoreOptions = {}): AutomationStore {
  try {
    return openStore(path.resolve(file), options);
  } catch {
    // 文件操作错误可能含用户目录，解析错误可能含任务正文，均不透传。
    throw new Error("Could not read automations");
  }
}
