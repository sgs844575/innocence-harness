import type { HarnessSettings } from "../../../../shared/ipc";
import type { PendingInputView } from "../../../../shared/pendingRecoveryIpc";
import type { ApprovalBlock, ApprovalCommand } from "../../../../shared/pendingApprovalIpc";

export type Translate = (key: string) => string;
export type ApprovalIssue = `approvalIssue.${ApprovalBlock | "preview" | "writeFailed" | "subagent"}`;
export type Outcome = "sent" | "discarded" | "removed" | "changed" | "updated" | "applied" | "rejected" | ApprovalIssue;
export type Feedback = Outcome | "copied" | "copyFailed";
export type Action = "send" | "discard" | ApprovalCommand["action"];

export function attachmentModelKey(settings: HarnessSettings | null) {
  const service = settings?.profiles.find((profile) => profile.id === settings.activeProfileId);
  const model = service?.models.find((entry) => entry.id === settings?.activeModel);
  return JSON.stringify([
    settings?.activeProfileId, settings?.activeModel, service?.enabled, model?.inputModalities,
    model?.vision, model?.pdf, model?.audio, model?.video,
    model?.maxInput, model?.contextWindow, model?.maxOutput, model?.reasoningTokenBudget,
    settings?.reasoningEffort, model?.selectedReasoningEffort, Boolean(service?.apiKey?.trim() || service?.apiKeyRef),
  ]);
}

/** 来源和宿主的阻止原因各自生效，不能因某项缺字段把任务或后台消息当作普通输入。 */
export function presentItem(item: PendingInputView, t: Translate, historyBlocked?: string) {
  const reason = item.reason ?? (item.source === "task" ? "task" : item.source === "main" ? undefined : "route");
  const copy = !!item.text.trim() && reason !== "uncertain";
  const warn = !!historyBlocked || !!reason;
  const remove = reason === "uncertain" || reason === "expired" || reason === "route" ||
    reason === "workspace" || reason === "unavailable" || item.source === "background";
  const tag = reason === "uncertain" ? "unchecked" : reason === "expired" ? "expiredTag"
    : !warn ? "unsent" : reason === "active" || reason === "unsupported" || reason === "missing" ? "blocked" : "readOnly";
  const why = reason === "task" ? "taskWhy" : reason === "route" && item.source === "background" ? "backgroundWhy"
    : reason === "missing" && !copy ? "missingOnly" : reason;
  const notice = why === "unsupported" && item.attachments.some(file => file.pages?.length)
    ? t("composer.attach.scanUnsupported") : why ? t("pendingRecovery." + why) : historyBlocked;
  const preview = item.text.trim().split(/\r?\n/, 1)[0] || item.attachments[0]?.name;
  return {
    copy, remove, notice, tag, preview, canSend: !warn, warning: warn && reason !== "expired",
    workspace: item.workspaceRoot || t("pendingRecovery.noFolder"), source: t("pendingRecovery." + item.source),
  };
}

export function receivedAt(timestamp: number, t: Translate) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return { day: t("pendingRecovery.unknownTime"), time: "", iso: undefined };
  const locale = t("pendingRecovery.locale") === "zh-CN" ? "zh-CN" : "en-US";
  return {
    day: date.toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" }),
    time: date.toLocaleTimeString(locale, { hourCycle: "h23", hour: "2-digit", minute: "2-digit" }),
    iso: date.toISOString(),
  };
}

export function attachmentSize(bytes: number, t: Translate) {
  const units = ["bytes", "kb", "mb", "gb"];
  let unit = 0;
  while (bytes >= 1024 && unit + 1 < units.length) {
    bytes /= 1024;
    unit++;
  }
  return t("pendingRecovery." + units[unit]).replace("{n}", String(Math.round(bytes * 10) / 10));
}
