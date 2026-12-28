// G-03a 会话费用与单价编辑：轮边界刷新、精确模型定位、会话隔离与弹窗回焦。
import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatMessage, ModelInfo, ModelPrices, SessionCostEstimate, TurnCostEstimate } from "../../../shared/ipc";
import type { HarnessSettingsPatch, ModelConfigurationMutation } from "../../../shared/settingsPatch";
import { useSessionCost } from "./useSessionCost";

interface ModelRatesTarget {
  sessionId: string;
  dialogKey: string;
  turn: TurnCostEstimate;
  model: ModelInfo;
}

export interface SessionCostOptions {
  sessionId: string | null;
  messages: readonly ChatMessage[];
  settings: { profiles: readonly { id: string; models: readonly ModelInfo[] }[] } | null;
  settingsViewOpen: boolean;
  patch: (patch: HarnessSettingsPatch) => Promise<void>;
}

/** 只取完成轮边界；复制历史没有 completion，不能触发或重复计费。 */
function costRefreshKey(sessionId: string | null, messages: readonly ChatMessage[]): string {
  if (sessionId === null) return "landing";
  let completed = 0;
  let lastCompletedId = "";
  for (const message of messages) {
    if (message.role !== "assistant" || message.streaming === true || message.completion === undefined) continue;
    completed += 1;
    lastCompletedId = message.id;
  }
  return `${sessionId}:${messages.length}:${completed}:${lastCompletedId}`;
}

export function useAppSessionCost({
  sessionId,
  messages,
  settings,
  settingsViewOpen,
  patch,
}: SessionCostOptions): {
  cost?: SessionCostEstimate;
  editCost?: (turn: TurnCostEstimate) => void;
  saveModelRates?: (profileId: string, modelId: string, prices: ModelPrices) => Promise<void>;
  saveModelConfiguration: (mutation: ModelConfigurationMutation) => Promise<void>;
  ratesTarget: ModelRatesTarget | null;
  closeRates: () => void;
  saveRates: (prices: ModelPrices) => Promise<void>;
  refresh: () => void;
} {
  const sessionCost = useSessionCost({ sessionId, refreshKey: costRefreshKey(sessionId, messages) });
  const [ratesTarget, setRatesTarget] = useState<ModelRatesTarget | null>(null);
  const ratesTargetRef = useRef<ModelRatesTarget | null>(null);
  ratesTargetRef.current = ratesTarget;
  const dialogSeqRef = useRef(0);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;

  const refresh = useCallback(() => {
    if (sessionId !== null && typeof window.innocencecode?.getSessionCost === "function") {
      sessionCost.refresh();
    }
  }, [sessionCost.refresh, sessionId]);

  // 首次打开与返回聊天时读取；useSessionCost 已按会话/轮边界去重。
  useEffect(() => {
    if (!settingsViewOpen) refresh();
  }, [refresh, settingsViewOpen]);

  const saveAndRefresh = useCallback(async (changes: HarnessSettingsPatch): Promise<void> => {
    const targetSession = activeSessionRef.current;
    await patch(changes);
    // 宿主已提交最新单价：强制新请求，不复用保存前的在途结果。
    if (targetSession !== null && targetSession === activeSessionRef.current) sessionCost.refresh(true);
  }, [patch, sessionCost.refresh]);

  const saveModelRates = useCallback((profileId: string, modelId: string, prices: ModelPrices) =>
    saveAndRefresh({ modelRates: { profileId, modelId, prices } }), [saveAndRefresh]);

  const saveModelConfiguration = useCallback((modelConfiguration: ModelConfigurationMutation) =>
    saveAndRefresh({ modelConfiguration }), [saveAndRefresh]);

  const editCost = useCallback((turn: TurnCostEstimate) => {
    if (turn.editable !== true || turn.providerId === undefined || turn.modelId === undefined) return;
    const message = messages.find((candidate) => candidate.id === turn.messageId);
    if (message?.role !== "assistant" || message.streaming === true || message.completion === undefined) return;
    // 只认宿主回执中的精确组合；重复定义或已移除的模型也不猜测。
    const matches = (settings?.profiles ?? []).flatMap((profile) =>
      profile.id === turn.providerId ? profile.models : [],
    ).filter((model) => model.id === turn.modelId);
    const model = matches.length === 1 ? matches[0] : undefined;
    if (!model || sessionId === null) return;
    dialogSeqRef.current += 1;
    setRatesTarget({ sessionId, dialogKey: String(dialogSeqRef.current), turn, model });
  }, [messages, sessionId, settings?.profiles]);

  const closeRates = useCallback(() => {
    ratesTargetRef.current = null;
    setRatesTarget(null);
  }, []);

  useEffect(() => {
    ratesTargetRef.current = null;
    setRatesTarget(null);
  }, [sessionId]);

  // 迟到保存只关闭它自己的弹窗；不能关掉切换会话后新开的编辑目标。
  const saveRates = useCallback(async (prices: ModelPrices): Promise<void> => {
    const target = ratesTargetRef.current;
    if (target === null) return;
    await saveModelRates(target.turn.providerId!, target.turn.modelId!, prices);
    if (ratesTargetRef.current?.dialogKey === target.dialogKey) {
      ratesTargetRef.current = null;
      setRatesTarget(null);
    }
  }, [saveModelRates]);

  return {
    cost: sessionCost.cost,
    editCost,
    saveModelRates,
    saveModelConfiguration,
    ratesTarget,
    closeRates,
    saveRates,
    refresh,
  };
}
