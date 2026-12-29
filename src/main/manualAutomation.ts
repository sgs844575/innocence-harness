import { automationLimitReached, type AutomationService } from "@innocenceharness/harness-automation";
import { canRunOnce, type AutomationRunOnceRequest, type AutomationRunOnceResult, type AutomationTargetPreview } from "../shared/automationIpc";
import type { ChatAutomationStartedEvent, ChatMessage } from "../shared/ipc";
import type { ManualTurnLifecycle, ManualTurnTarget } from "./automationRuntimeAdapter";

interface Binding { taskId: string; routeId: string }
interface ManualPorts {
  asShown?(sessionId: string, expected: AutomationTargetPreview): boolean;
  service(): Pick<AutomationService, "list" | "trigger">;
  session(id: string): { messages: ChatMessage[]; workspaceRoot?: string; aux?: boolean };
  fallbackRoot(sessionId: string): string;
  binding(id: string): Binding | undefined;
  getRoute(taskId: string, routeId: string): (Binding & { sessionId: string; workspaceRoot: string }) | undefined;
  publish(event: ChatAutomationStartedEvent): void;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

/** 目标和执行权限只从宿主取得。选择未绑定任务的本次目标不修改原定义。 */
export function createManualAutomation(ports: ManualPorts) {
  const pending = new Set<{ sessionId: string; index: number }>();

  function resolve(sessionId: string) {
    const session = ports.session(sessionId);
    if (session.aux) throw new Error("Invalid automation target");
    const binding = ports.binding(sessionId);
    if (!binding) return { session, taskId: "", routeId: "main", root: session.workspaceRoot || ports.fallbackRoot(sessionId) };
    const route = ports.getRoute(binding.taskId, binding.routeId);
    if (!route || route.sessionId !== sessionId || route.taskId !== binding.taskId ||
        route.routeId !== binding.routeId || !route.workspaceRoot) throw new Error("Automation route unavailable");
    return { session, taskId: route.taskId, routeId: route.routeId, root: route.workspaceRoot };
  }

  async function run(input: AutomationRunOnceRequest): Promise<AutomationRunOnceResult> {
    const failed = { status: "failed" } as const;
    try {
      if (!input || typeof input !== "object" || Array.isArray(input) ||
          !["id", "sessionId", "updatedAt"].every((key) => Object.hasOwn(input, key)) ||
          Object.keys(input).some((key) => !["id", "sessionId", "updatedAt", "testRun", "expectedTarget"].includes(key))) return failed;
      const { id, sessionId, updatedAt } = input;
      const testRun = Object.hasOwn(input, "testRun");
      if (!validId(id) || !validId(sessionId) || !Number.isSafeInteger(updatedAt) || updatedAt < 0 ||
          (testRun && input.testRun !== true)) return failed;
      const service = ports.service();
      const definition = service.list().find((item) => item.id === id);
      if (!definition?.enabled || definition.updatedAt !== updatedAt || automationLimitReached(definition) ||
          (definition.targetSessionId !== undefined && definition.targetSessionId !== sessionId)) return failed;
      if (!canRunOnce(definition.candidate) && (!testRun || definition.targetSessionId !== sessionId)) return failed;
      if (input.expectedTarget !== undefined && !ports.asShown?.(sessionId, input.expectedTarget)) return failed;
      resolve(sessionId);
      const outcome = await service.trigger(id, {
        trigger: "manual", sessionId, routeId: "main", runOnce: true,
        ...(testRun && { expectedUpdatedAt: updatedAt }),
      });
      if (outcome?.status === "cancelled") return { status: "cancelled" };
      if (outcome?.status === "completed") {
        if (definition.loop) {
          try {
            const saved = service.list().find((item) => item.id === id);
            if (saved?.enabled === false && saved.createdAt === definition.createdAt &&
                Number.isSafeInteger(saved.updatedAt) && saved.updatedAt > updatedAt) {
              return { status: "completed", disabledAt: saved.updatedAt };
            }
          } catch { /* 已完成的回合不因刷新开关失败而改判。 */ }
        }
        return { status: "completed" };
      }
    } catch {
      // 宿主错误可能含本机路径或模型诊断，只回传可展示的状态。
    }
    return failed;
  }

  /** 排队时仅记住插入位置。真正开始时才发布，晚到的人工输入保持在本轮之后。 */
  function prepare(target: ManualTurnTarget): ManualTurnLifecycle {
    const { sessionId, taskId, routeId, text, messageId } = target;
    const original = resolve(sessionId);
    if (original.taskId !== taskId || original.routeId !== routeId) throw new Error("Automation target changed");
    const slot = { sessionId, index: original.session.messages.length };
    pending.add(slot);
    let started = false;
    function validate(workspaceRoot?: string) {
      const current = resolve(sessionId);
      if (!pending.has(slot) || current.session !== original.session || current.root !== original.root ||
          (workspaceRoot !== undefined && original.root && workspaceRoot !== original.root) ||
          current.taskId !== taskId || current.routeId !== routeId || current.session.messages.length < slot.index) {
        throw new Error("Automation target changed");
      }
    }
    return {
      validate,
      start() {
        if (started) return;
        validate();
        started = true;
        pending.delete(slot);
        const createdAt = Date.now();
        ports.publish({
          ...slot,
          prompt: { id: `${messageId}_prompt`, role: "user", parts: [{ type: "text", text }], createdAt },
          assistant: { id: messageId, role: "assistant", parts: [], createdAt, streaming: true },
        });
        inserted(sessionId, slot.index);
      },
      dispose() { pending.delete(slot); },
    };
  }
  /** 先于排队执行的恢复消息也要占据一对位置。只有真实发布后才调整。 */
  function inserted(sessionId: string, index: number) {
    for (const other of pending) {
      if (other.sessionId === sessionId && other.index >= index) other.index += 2;
    }
  }
  /** 引导输入已在聊天列表中出现，若由前台消费，它应排在所有等待任务之前。
   * 未消费的输入稍后会转入队尾，须同时修正等待期间新加入的任务位置。 */
  function steered(sessionId: string) {
    for (const slot of pending) if (slot.sessionId === sessionId) slot.index += 1;
    return () => {
      for (const slot of pending) if (slot.sessionId === sessionId) slot.index -= 1;
    };
  }
  function withdrawn(sessionId: string, indices: readonly number[]) {
    for (const slot of pending) {
      if (slot.sessionId === sessionId) slot.index -= indices.filter((index) => index < slot.index).length;
    }
  }
  return { run, prepare, steered, withdrawn, inserted };
}
