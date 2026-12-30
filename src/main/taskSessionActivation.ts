
import fs from "node:fs/promises";
import path from "node:path";
import {
  TASK_ID_PATTERN, TaskCommandError, type TaskCommandService as CoreService, type WorkspaceKind,
} from "@innocenceharness/task-core";
import { openTaskRepository } from "@innocenceharness/task-workspace";
import type { TaskStartResponse } from "../shared/taskIpc";
import type { TaskCommandService, TaskCommandServiceDeps } from "./taskCommandService";
import type { TaskHandle } from "./taskRuntimeBridge";

type Activation = Pick<TaskCommandService, "startTask" | "recoverTask" | "switchRoute">;
interface KnownTask {
  taskId: string;
  workspaceKind: WorkspaceKind;
}

/** 只查询归属。完整任务视图会扫描文件，必须在工作树恢复之后获取。 */
async function findTask(deps: TaskCommandServiceDeps, sessionId: string): Promise<KnownTask | undefined> {
  const { bridge, taskStorageDir } = deps;
  for (const taskId of bridge.listTasks()) {
    const handle = bridge.get(taskId);
    if (handle?.sessionId === sessionId) return handle;
  }

  const entries = await fs.readdir(path.join(taskStorageDir, "tasks"), { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isDirectory() || !TASK_ID_PATTERN.test(entry.name)) continue;
    const handle = bridge.get(entry.name);
    if (handle) {
      if (handle.sessionId === sessionId) return handle;
      continue;
    }
    const repository = await openTaskRepository(taskStorageDir, entry.name);
    const [created, head] = await Promise.all([
      repository.list().then(events => events.find(event => event.type === "taskCreated")).catch(() => undefined),
      repository.readTaskHead().catch(() => null),
    ]);
    if (created?.sessionId !== sessionId && head?.sessionId !== sessionId) continue;
    if (created?.taskId === entry.name && (!head || (head.taskId === entry.name && head.sessionId === created.sessionId)))
      return created;
    // 缺失或冲突的事件不能作为另建任务的依据。两种来源各自保留已知的归属。
    for (const owner of new Set([created?.sessionId, head?.sessionId])) {
      if (typeof owner === "string" && owner.trim()) deps.onPersistedSession?.(owner);
    }
    throw new TaskCommandError("invalid-request", "Task history unavailable");
  }
}

// 按任务实际存活的句柄共享窗口选择。释放后的同名任务不能继承它。
const selected = new WeakMap<TaskHandle, { routeId: string }>();

/** 启动扫描只能为尚未选择的活任务补绑定，不能覆盖并发完成的打开、切换或分叉。 */
export function bindRecoveredRoute(
  deps: Pick<TaskCommandServiceDeps, "bridge" | "onSessionTaskRoute">,
  state: { sessionId: string; taskId: string; activeRouteId: string },
) {
  const { taskId, sessionId, activeRouteId } = state;
  const owner = deps.bridge.get(taskId);
  if (!owner || selected.has(owner) || owner.sessionId !== sessionId || owner.taskId !== taskId) return;
  const route = deps.bridge.getRoute(taskId, activeRouteId);
  if (route?.sessionId === sessionId && route.taskId === taskId && route.routeId === activeRouteId)
    deps.onSessionTaskRoute?.(sessionId, taskId, activeRouteId);
}

/** 任务首次关联、恢复及重开共用一条核实路径。已释放的旧句柄不能代替活动路由。 */
export function createTaskSessionActivation(deps: TaskCommandServiceDeps, service: CoreService) {
  const { bridge } = deps;

  function bindRoute(taskId: string, routeId: string) {
    const owner = bridge.get(taskId);
    const route = bridge.getRoute(taskId, routeId);
    if (owner && route && route.sessionId === owner.sessionId && route.taskId === taskId && route.routeId === routeId) {
      selected.set(owner, { routeId });
      deps.onSessionTaskRoute?.(route.sessionId, taskId, routeId);
    }
  }

  async function activate(known: KnownTask, sessionId: string, retry = false): Promise<TaskStartResponse> {
    const { taskId, workspaceKind } = known;
    const initial = bridge.get(taskId);
    const before = initial && selected.get(initial);
    deps.onPersistedSession?.(sessionId);
    const view = retry || (!initial && workspaceKind === "git") ? await service.recover(taskId) : await service.get(taskId);
    const routeId = view.activeRouteId;
    const handle = bridge.get(taskId);
    const route = bridge.getRoute(taskId, routeId);
    const after = handle && selected.get(handle);
    if (view.taskId !== taskId || view.sessionId !== sessionId || view.workspaceKind !== workspaceKind ||
        (initial && initial !== handle) || (after && before !== after && after.routeId !== routeId) ||
        ((handle || workspaceKind === "git") && (!handle || !route || route.sessionId !== sessionId ||
          route.taskId !== taskId || route.routeId !== routeId))) {
      throw new TaskCommandError("version-conflict", "Task route changed during activation");
    }
    if (handle) selected.set(handle, { routeId });
    deps.onSessionTaskRoute?.(sessionId, taskId, routeId);
    return { ...view, routeId, gitBranch: null };
  }

  async function open(request: Parameters<Activation["startTask"]>[0]) {
    const { sessionId } = request;
    const existing = await findTask(deps, sessionId);
    if (existing) return activate(existing, sessionId);
    if (request.create === false) return null;
    const workspaceRoot = await deps.resolveSessionRoot(sessionId);
    if (!workspaceRoot)
      throw new TaskCommandError("invalid-request", "Session has no workspace root to start a task from");
    let handle: TaskHandle;
    try {
      handle = await bridge.start({ sessionId, workspaceRoot, mode: request.mode ?? "baseline" });
    } catch (error) {
      const raced = await findTask(deps, sessionId);
      if (raced) return activate(raced, sessionId);
      throw error;
    }
    return activate(handle, sessionId);
  }

  // 同会话查找和首建共用队列。探测请求同样要等前一次首建发布后再读取。
  const openings = new Map<string, Promise<void>>();
  const commands: Activation = {
    startTask(request) {
      const id = request.sessionId;
      const result = (openings.get(id) ?? Promise.resolve()).then(() => open(request));
      const settled = result.then(() => {}, () => {});
      openings.set(id, settled);
      void settled.then(() => { if (openings.get(id) === settled) openings.delete(id); });
      return result;
    },
    async recoverTask(taskId) {
      if (!await bridge.exists(taskId)) throw new TaskCommandError("task-not-found", "Unknown task");
      const created = (await bridge.listEvents(taskId)).find(event => event.type === "taskCreated");
      if (!created || created.taskId !== taskId) throw new TaskCommandError("task-not-found", "Unknown task");
      const view = await activate(created, created.sessionId, true);
      const { sessionId, status, activeRouteId, mode, workspaceKind, version } = view;
      return { taskId, sessionId, status, activeRouteId, mode, workspaceKind, version, gitBranch: null };
    },
    async switchRoute(taskId, routeId) {
      const summary = await service.switchRoute(taskId, routeId);
      bindRoute(taskId, routeId);
      return { ...summary };
    },
  };
  return { commands, bindRoute };
}
