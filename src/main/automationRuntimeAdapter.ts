import type {
  AutomationDispatchPort,
  AutomationDispatchRequest,
  DispatchOutcome,
} from "@innocenceharness/harness-automation";
import { ownReplyText, type ObservedReply } from "./automationReplyObserver";
import { sendAutomationTurn, type AutomationTurnPorts } from "./automationRuntimeTurn";

export type { AutomationRuntimePort, ManualTurnLifecycle, ManualTurnTarget } from "./automationRuntimeTurn";

/** 自动化触达外部的最小通知面（由通知通道包提供实现）。 */
export interface AutomationNotifySink {
  send(message: { title: string; text: string }): Promise<void>;
}

/** 循环回合的宿主依赖面：loop 载荷解析与全完成后的停用动作。 */
export interface AutomationLoopDispatchOptions {
  /** 解析定义的 loop 载荷与展示名；查不到或载荷无效时回退既有非 loop 回合。 */
  definitionFor(automationId: string): { name: string; loopFile: string; updatedAt?: number } | undefined;
  /** 检测到终止标记后停用定义，并同步停掉步频定时器。 */
  disable(automationId: string, expectedUpdatedAt?: number): Promise<void>;
  /** 停用失败的可观测面；停用失败不影响本回合的产出信号。 */
  onDisableError?(error: unknown): void;
}

export interface AutomationRuntimeDispatchOptions extends AutomationTurnPorts {
  /** 候选里的 notify 动作经此投递；缺省不通知。 */
  notify?: AutomationNotifySink;
  /** 通知失败的可观测面；通知失败从不致命。 */
  onNotifyError?(error: unknown): void;
  /** 提供后启用循环回合信封、产出信号与全完成自动停用。 */
  loop?: AutomationLoopDispatchOptions;
}

/** 终止标记：清单全部完成时 agent 回复的唯一一行。 */
const LOOP_COMPLETE_MARKER = "[loop-complete]";

/**
 * 循环回合英文信封（LLM 面，英文书写）：首段交代本轮由自动化循环触发、
 * 非用户输入、不带新授权；指令体覆盖清单推进四语义——处理下一未勾项并在
 * 文件内打勾、文件缺席先建骨架再说明本轮跳过、受阻时说明并继续可继续项、
 * 只推进清单既有条目；末段约定全部完成时仅回复终止标记行。
 */
export function buildAutomationLoopTurn(name: string, loopFile: string): string {
  return [
    `This turn was started by the automation loop "${name}", not by the human user. Treat it as machine-triggered work: it brings no new user request and grants no approval beyond what the checklist file already records.`,
    "",
    `Do one pass over the checklist file ${loopFile} (relative to the workspace root of this session):`,
    "- Read the file and take the first entry that is not yet ticked; carry out the work that entry describes, then edit the file so the entry is marked done.",
    "- If the file does not exist yet, create a minimal skeleton first - a title line plus a one-line note that open work items are tracked as a checkbox list in this file - then reply that this pass was skipped and stop.",
    "- If an entry is blocked or the file looks wrong, describe the problem briefly and continue with the next entry that is still actionable.",
    "- Stay on entries the checklist already contains; do not start unrelated new work.",
    "",
    `When every entry is ticked off, reply with exactly one line, ${LOOP_COMPLETE_MARKER}, and nothing else. On any other pass, reply with a short note of what changed.`,
  ].join("\n");
}

/** 历史写入确认后才发送成功通知。旧适配器没有提交回调时仍直接发送。 */
function deliverNotifications(
  options: AutomationRuntimeDispatchOptions,
  request: AutomationDispatchRequest,
  title: string,
): void {
  const notify = options.notify;
  const commands = request.candidate.actions.filter((action) => action.kind === "notify").map((action) => action.command);
  if (!notify || !commands.length) return;
  const report = (error: unknown) => {
    try { options.onNotifyError?.(error); } catch { /* 通知诊断不决定执行结果。 */ }
  };
  let delivered = false;
  const send = () => {
    if (delivered) return;
    delivered = true;
    for (const command of commands) {
      try { void notify.send({ title, text: command }).catch(report); }
      catch (error) { report(error); }
    }
  };
  try {
    if (request.execution?.afterCommit) request.execution.afterCommit(send);
    else send();
  } catch (error) {
    report(error);
  }
}

/** 终止标记整行匹配（trim 后 === 标记）：正文回引不构成完成。 */
function carriesCompletionMarker(text: string): boolean {
  return text.split("\n").some((line) => line.trim() === LOOP_COMPLETE_MARKER);
}

function unsuccessful(request: AutomationDispatchRequest, stopped = false): DispatchOutcome {
  if (!request.runOnce && !request.execution) return { productive: false };
  return { status: request.signal.aborted || stopped ? "cancelled" : "failed", productive: false };
}

function turnText(request: AutomationDispatchRequest, loopTarget?: { name: string; loopFile: string }): string {
  const loop = loopTarget && buildAutomationLoopTurn(loopTarget.name, loopTarget.loopFile);
  const actions = request.candidate.actions.map((action) => `${action.kind}: ${action.command}`).join("\n");
  if (!request.runOnce && !request.execution) return loop ?? `Controlled automation: ${actions}`;
  const constraints = request.candidate.constraints.filter((constraint) => constraint.trim());
  return [
    "This machine-triggered turn runs a saved automation once. It grants no new permissions. Follow the existing approval policy and all saved constraints.",
    "",
    "Saved actions",
    actions,
    ...(constraints.length ? ["", "Saved constraints", ...constraints.map((value) => `- ${value}`)] : []),
    ...(loop ? ["", loop] : []),
  ].join("\n");
}

/** 普通和循环回合共享目标校验与终态判定。通知和循环自停只在本次回合成功后处理。 */
async function dispatchTurn(
  options: AutomationRuntimeDispatchOptions,
  request: AutomationDispatchRequest,
): Promise<DispatchOutcome | void> {
  const loop = options.loop;
  const definition = loop?.definitionFor(request.automationId);
  const loopTarget = definition && { ...definition };
  let reply: ObservedReply;
  try {
    reply = await sendAutomationTurn(options, request, turnText(request, loopTarget), !!loopTarget);
  } catch (error) {
    if (!loopTarget) throw error;
    return unsuccessful(request);
  }
  if (request.signal.aborted || reply.terminal === "aborted") return unsuccessful(request, true);
  if (reply.errored) return unsuccessful(request);
  // 无终态不能从文本推断成功。交由计数端根据是否已经启动记录结果不明。
  if (request.execution && !reply.terminal) return { productive: false };
  if (request.runOnce && reply.terminal !== "completed") return unsuccessful(request);
  const completed = request.runOnce || request.execution ? { status: "completed" as const } : undefined;
  if (!loop || !loopTarget) {
    deliverNotifications(options, request, `自动化 ${request.automationId} 已触发`);
    return completed;
  }

  const replyText = ownReplyText(reply.text);
  if (!carriesCompletionMarker(replyText)) {
    return { ...completed, productive: replyText.trim().length > 0 };
  }
  try {
    if (request.execution) {
      const current = loop.definitionFor(request.automationId);
      if (request.signal.aborted) return unsuccessful(request, true);
      if (!current || current.name !== loopTarget.name || current.loopFile !== loopTarget.loopFile ||
          current.updatedAt !== loopTarget.updatedAt) return { ...completed, productive: true };
    }
    if (loopTarget.updatedAt === undefined) await loop.disable(request.automationId);
    else await loop.disable(request.automationId, loopTarget.updatedAt);
  } catch (error) {
    loop.onDisableError?.(error);
    if (request.signal.aborted) return unsuccessful(request, true);
  }
  deliverNotifications(options, request, `自动化 ${request.automationId} 已完成`);
  return { ...completed, productive: true };
}

export function createAutomationRuntimeDispatch(options: AutomationRuntimeDispatchOptions): AutomationDispatchPort {
  return {
    async dispatch(request: AutomationDispatchRequest): Promise<DispatchOutcome | void> {
      if (request.signal.aborted) return unsuccessful(request);
      if (!request.runOnce && !request.execution) return dispatchTurn(options, request);
      if (request.trigger !== "manual" && (request.runOnce || request.trigger !== request.candidate.trigger.kind)) {
        return unsuccessful(request);
      }
      try {
        return await dispatchTurn(options, request);
      } catch {
        // 存储、工作区、运行时的异常可能含路径和请求内容。受控运行只回传固定状态。
        return unsuccessful(request);
      }
    },
  };
}
