import type { InstructionSession } from "../../../../../shared/workspaceInstructionsIpc";

export type Label = (key: string, values?: Record<string, string | number>) => string;

export function labels(t: (key: string) => string): Label {
  return (key, values) => t("settings.instructions." + key)
    .replace(/\{(\w+)\}/g, (token, field: string) => String(values?.[field] ?? token));
}

/** 后四位起步，下一轮只对仍重号的会话延长后缀。 */
export function shortIds(sessions: InstructionSession[]) {
  const pending = new Set(sessions.map(chat => chat.sessionId));
  const result = new Map<string, string>();
  for (let n = 4; pending.size; n++) {
    const groups = new Map<string, string[]>();
    for (const id of pending) {
      const suffix = id.slice(-n);
      const group = groups.get(suffix);
      if (group) group.push(id);
      else groups.set(suffix, [id]);
    }
    pending.clear();
    for (const [suffix, group] of groups) {
      if (group.length === 1) result.set(group[0], suffix);
      else for (const id of group) pending.add(id);
    }
  }
  return result;
}

export function chatName(chat: InstructionSession, short: ReadonlyMap<string, string>, label: Label) {
  const { sessionId, project, title } = chat;
  return [project || label("unknownProject"), short.get(sessionId) ?? sessionId, title].join(" · ");
}

const formatter = new Intl.NumberFormat("en-US");
export const number = (value: number) => formatter.format(value);
export const bytes = (value: number, label: Label) =>
  value === 1 ? label("byte") : label("bytes", { n: number(value) });
export const units = (value: number, label: Label) =>
  value % 1024 === 0 ? number(value / 1024) + " KiB" : bytes(value, label);
/** 路径仅用于展示，读取和写入均经主机签发的引用。 */
export const leaf = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
