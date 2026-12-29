import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AutomationStore, AutomationTarget } from "@innocenceharness/harness-automation";
import type { AutomationTargetPreview } from "../shared/automationIpc";
import { workspaceIdentity, type InputTarget } from "./pendingInputContext";
import { sessionScratchDir } from "./sessionScratch";
import {
  createSession, deleteSession, getSession, getSessionTranscriptPath, getSidebarState, requireSessionHistory,
} from "./sessions";

interface Ports {
  dataRoot(): string;
  ready(sessionId: string): boolean;
  resolve(sessionId: string): InputTarget;
}

function unavailable(): never { throw new Error("Automation target unavailable"); }

/** 调度、试运行和历史定位均由宿主重取真实会话与工作目录。 */
export function createAutomationTargets(ports: Ports) {
  function preview(sessionId: string): AutomationTargetPreview {
    if (typeof sessionId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) || !ports.ready(sessionId)) unavailable();
    const session = requireSessionHistory(sessionId);
    if (session.aux || getSidebarState().archived[sessionId]) unavailable();
    const { taskId, routeId, workspaceRoot, recoverable, background } = ports.resolve(sessionId);
    if (!workspaceRoot || !routeId || background) unavailable();
    if (!taskId) {
      // 不把全局最后打开的项目当作无项目会话的授权。
      const bound = session.workspaceRoot || sessionScratchDir(sessionId);
      if (!recoverable || routeId !== "main" || !bound || path.relative(bound, workspaceRoot)) unavailable();
    }
    const workspaceId = workspaceIdentity(workspaceRoot);
    if (!workspaceId) unavailable();
    return { sessionId, createdAt: session.createdAt, routeId, taskId, workspaceId, workspaceRoot };
  }

  function resolve(sessionId: string): AutomationTarget {
    const { createdAt, routeId, taskId, workspaceId } = preview(sessionId);
    return { sessionId, sessionCreatedAt: createdAt, routeId, taskId, workspaceId };
  }

  function asShown(sessionId: string, expected: AutomationTargetPreview): boolean {
    return isDeepStrictEqual(preview(sessionId), expected);
  }

  function matches(target: AutomationTarget): boolean {
    try {
      const current = resolve(target.sessionId);
      return current.sessionCreatedAt === target.sessionCreatedAt && current.taskId === target.taskId &&
        current.routeId === target.routeId && current.workspaceId === target.workspaceId;
    } catch { return false; }
  }

  /** 空工作区与普通项目相同，按绝对路径持有。删除定义、切换数据根都不搬移或清空产物。 */
  function independent(title: string) {
    const dataRoot = ports.dataRoot();
    const base = path.join(dataRoot, "automation-workspaces");
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const parent = fs.lstatSync(base);
    const canonical = path.join(fs.realpathSync.native(dataRoot), "automation-workspaces");
    if (parent.isSymbolicLink() || !parent.isDirectory() || path.relative(canonical, fs.realpathSync.native(base))) unavailable();

    const root = fs.mkdtempSync(path.join(canonical, "work-"));
    const key = workspaceIdentity(root);
    let sessionId: string | undefined;
    function rollback() {
      try {
        if (!key || workspaceIdentity(root) !== key || fs.readdirSync(root).length) return;
        if (sessionId) {
          const session = getSession(sessionId);
          if (!session || session.workspaceRoot !== root || session.messages.length || session.messageCount) return;
          deleteSession(sessionId);
        }
        fs.rmdirSync(root);
      } catch { /* 只清理本次新建且仍为空的目录。 */ }
    }
    try {
      if (!key || path.dirname(fs.realpathSync.native(root)) !== canonical || fs.readdirSync(root).length) unavailable();
      sessionId = createSession({ title, workspaceRoot: root }).id;
      const transcript = getSessionTranscriptPath(sessionId);
      if (!transcript || !fs.lstatSync(transcript).isFile() || resolve(sessionId).workspaceId !== key) unavailable();
      return { sessionId, rollback };
    } catch {
      rollback();
      return unavailable();
    }
  }

  return { resolve, preview, asShown, matches, independent };
}
export type AutomationTargets = ReturnType<typeof createAutomationTargets>;

/** 旧定义首次可信解析后在本次启动内固定身份。只读查询不写盘，执行或编辑时随定义一起保存。 */
export function rememberLegacyTargets(store: AutomationStore, targets: Pick<AutomationTargets, "resolve">): AutomationStore {
  const observed = new Map<string, AutomationTarget>();
  return {
    list() {
      return store.list().map((item) => {
        if (item.target || !item.targetSessionId) return item;
        const previous = observed.get(item.id);
        if (previous) return { ...item, target: { ...previous } };
        try {
          const current = targets.resolve(item.targetSessionId);
          observed.set(item.id, { ...current });
          return { ...item, target: current };
        } catch { return item; }
      });
    },
    save(item) {
      store.save(item);
      if (item.target || !item.targetSessionId) observed.delete(item.id);
    },
    remove(id) {
      const removed = store.remove(id);
      if (removed) observed.delete(id);
      return removed;
    },
  };
}
