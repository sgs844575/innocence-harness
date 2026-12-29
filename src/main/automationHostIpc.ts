import { ipcMain, type WebContents } from "electron";
import { AutomationIpcChannels as channels } from "../shared/automationIpc";
import type {
  AutomationConfirmRequest, AutomationRunOnceRequest, AutomationSaveRequest, AutomationTriggerRequest, AutomationUpdateRequest,
} from "../shared/automationIpc";
import * as host from "./harnessGlue";
import { confirmAutomationClose, watchAutomationDraft } from "./automationClose";
import { cancelGeneration, startGeneration } from "./automationGeneration";

/** 生成、编辑、读取和执行均只面向主窗口顶层文档。服务异常可能包含模型输出或旧磁盘原文。 */
export function registerAutomationIpc(owner: () => WebContents | undefined) {
  function register<A extends unknown[]>(channel: string, action: (...args: A) => unknown) {
    ipcMain.handle(channel, async (event, ...args) => {
      const { sender, senderFrame } = event;
      const current = () => !!senderFrame && sender === owner() && !sender.isDestroyed() && sender.mainFrame === senderFrame;
      if (!current()) throw new Error("Invalid message source");
      let value: unknown;
      try {
        value = await action(...args as A);
      } catch {
        throw new Error("Automation request failed");
      }
      if (!current()) throw new Error("Invalid message source");
      return value;
    });
  }
  register(channels.automationDraft, (active: boolean) => watchAutomationDraft(owner()!, active));
  register(channels.automationTarget, (sessionId: string) => host.getAutomationTarget(sessionId));
  register(channels.automationCloseConfirmed, (id: number) => confirmAutomationClose(owner()!, id));
  register(channels.automationCandidate, (prompt: string, id?: string) => id === undefined
    ? host.generateAutomationCandidate(prompt)
    : startGeneration(owner()!, id, (signal) => host.generateAutomationCandidate(prompt, signal)));
  register(channels.automationCancelCandidate, (id: string) => cancelGeneration(owner()!, id));
  register(channels.automationConfirm, (request: AutomationConfirmRequest) =>
    host.confirmAutomation(request.candidate, request.name, request.targetSessionId));
  register(channels.automationUpdate, (request: AutomationUpdateRequest) => {
    if (request.op === "setEnabled" && request.expectedActiveRunId !== undefined) {
      return host.setAutomationEnabled(request.id, request.enabled, request.expectedUpdatedAt, request.expectedActiveRunId);
    }
    const version: [] | [number] = request.expectedUpdatedAt === undefined ? [] : [request.expectedUpdatedAt];
    if (request.op === "setEnabled") return host.setAutomationEnabled(request.id, request.enabled, ...version);
    if (request.op !== undefined || !Number.isSafeInteger(request.expectedUpdatedAt)) throw new Error("Invalid automation operation");
    return host.updateAutomation(request.id, request.candidate, request.name, request.targetSessionId, request.enabled, request.expectedUpdatedAt);
  });
  register(channels.automationDelete, (id: string, version?: number, run?: string | null) => {
    if (run !== undefined) return host.deleteAutomation(id, version, run);
    return version === undefined ? host.deleteAutomation(id) : host.deleteAutomation(id, version);
  });
  register(channels.automationList, () => host.listAutomations());
  register(channels.automationTrigger, (request: AutomationTriggerRequest) => host.triggerAutomation(request));
  register(channels.automationRunOnce, (request: AutomationRunOnceRequest) => host.runAutomationOnce(request));
  register(channels.automationSave, (request: AutomationSaveRequest) => host.saveAutomation(request));
  register(channels.automationHistory, (id: string) => host.automationHistory(id));
  register(channels.automationLocate, (id: string, runId: string) => host.locateAutomationRun(id, runId));
}
