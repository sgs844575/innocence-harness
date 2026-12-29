import type { Session } from "../../../shared/ipc";
import { projectName, withoutAuxSessions } from "./useSessions";

function duplicates(values: string[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return repeated;
}

/** 从末四位开始，仅在重号时扩展。短编号只用于显示，提交时始终使用完整编号。 */
function shortIds(ids: string[]): Map<string, string> {
  const result = new Map<string, string>();
  let pending = ids;
  for (let width = 4; pending.length; width++) {
    const repeated = duplicates(pending.map((id) => id.slice(-width)));
    pending = pending.filter((id) => {
      const suffix = id.slice(-width);
      if (id.length > width && repeated.has(suffix)) return true;
      result.set(id, suffix);
      return false;
    });
  }
  return result;
}

export interface AutomationTarget {
  value: string;
  label: string;
  title: string;
  chatName: string;
  project: string;
  path?: string;
  createdAt?: number;
  shortId?: string;
  /** 同一会话移除后重新出现，也要再次确认。 */
  generation?: number;
}

export function automationTargets(
  sessions: Session[], noProject: string, archived: Readonly<Record<string, boolean>> = {},
): AutomationTarget[] {
  const repeated = duplicates(sessions.map((session) => session.id));
  const chats = withoutAuxSessions(sessions)
    .filter(({ id }) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id) && !repeated.has(id) && archived[id] !== true)
    .map(({ id, workspaceRoot, title, createdAt }) => {
      const path = workspaceRoot?.trim() || noProject;
      const name = projectName(path);
      const chars = Array.from(name);
      const project = chars.length > 10 ? chars.slice(0, 10).join("") + "…" : name;
      return { id, path, root: workspaceRoot ?? "", createdAt, title, project, group: JSON.stringify([project, title]) };
    });
  const ids = shortIds(chats.map((chat) => chat.id));
  const sameTitle = duplicates(chats.map((chat) => chat.group));
  return chats.map(({ id, path, root, createdAt, title, project, group }) => {
    const reference = `${project} · ${ids.get(id)}`;
    return {
      value: id,
      path: root,
      createdAt,
      shortId: ids.get(id),
      label: `${reference} · ${title}`,
      title: `${path} · ${id} · ${title}`,
      chatName: title,
      project: sameTitle.has(group) ? reference : project,
    };
  });
}
