import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseStoredCandidate, type AutomationDefinition, type AutomationStore } from "@innocenceharness/harness-automation";

interface AutomationDocument {
  version: 1;
  definitions: AutomationDefinition[];
}

function clone(definition: AutomationDefinition): AutomationDefinition {
  return structuredClone(definition);
}

function checkEntry(item: AutomationDefinition): void {
  if (typeof item?.id !== "string" || !item.id || item.id !== item.id.trim() ||
      typeof item.name !== "string" || !item.name.trim() || typeof item.enabled !== "boolean" ||
      !parseStoredCandidate(item.candidate)) {
    throw new Error("Invalid automation entry");
  }
}

function readDocument(file: string): AutomationDocument {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<AutomationDocument>;
    if (parsed?.version !== 1 || !Array.isArray(parsed.definitions)) {
      throw new Error("Invalid automation document");
    }
    const ids = new Set<string>();
    for (const item of parsed.definitions) {
      checkEntry(item);
      if (ids.has(item.id)) throw new Error("Duplicate automation id");
      ids.add(item.id);
    }
    return { version: 1, definitions: parsed.definitions };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, definitions: [] };
    // 保留原文件，避免空列表覆盖数据。解析异常可能包含原文，不传给日志或界面。
    throw new Error("Could not read automations");
  }
}

export function createAutomationStore(file: string): AutomationStore {
  let document = readDocument(file);
  // 只有原子替换成功后才发布新列表，失败时调度器和内存继续使用原有定义。
  const persist = (definitions: AutomationDefinition[]): void => {
    const next: AutomationDocument = { version: 1, definitions };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = file + "." + randomUUID() + ".tmp";
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify(next, null, 2), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, file);
      document = next;
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch { /* 保留原始错误 */ }
      throw error;
    }
  };
  return {
    list: () => document.definitions.map(clone),
    save: (definition) => {
      checkEntry(definition);
      const next = document.definitions.slice();
      const index = next.findIndex((item) => item.id === definition.id);
      next[index < 0 ? next.length : index] = clone(definition);
      persist(next);
    },
    remove: (id) => {
      const index = document.definitions.findIndex((definition) => definition.id === id);
      if (index < 0) return false;
      const next = document.definitions.slice();
      next.splice(index, 1);
      persist(next);
      return true;
    },
  };
}
