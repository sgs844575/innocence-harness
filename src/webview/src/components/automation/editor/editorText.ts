import type { StoredAutomationCandidate } from "../../../../../shared/automationIpc";
import type { AutomationTranslate } from "../contracts";
import { duration, legacy, splitTime } from "./automationDraft";

export type Label = (key: string, values?: Record<string, string | number>) => string;
export const labels = (t: AutomationTranslate): Label => (key, values) =>
  t("automation.editor." + key).replace(/\{(\w+)\}/g, (_, field: string) => String(values?.[field] ?? ""));

export const actionNames = { "run-command": "command", review: "reviewAction", notify: "notify" } as const;
export const hints = { "run-command": "commandHint", review: "reviewHint", notify: "notifyHint" } as const;

export function formatTime(ms: number, label: Label): string {
  if (ms % 60_000) return label("milliseconds", { n: ms.toLocaleString("en-US") });
  const { interval, unit } = splitTime(ms);
  return interval + " " + label(unit + (interval === "1" ? "One" : ""));
}

export function triggerLabel(trigger: StoredAutomationCandidate["trigger"], label: Label): string {
  if (trigger.kind === "manual") return label("manual");
  const ms = duration(trigger);
  if (ms === undefined) return label("manualOnly") + " · " + trigger.expression;
  const time = legacy(trigger) ? label("milliseconds", { n: ms.toLocaleString("en-US") }) : formatTime(ms, label);
  return label(trigger.kind === "idle" ? "onIdle" : "scheduled", { time });
}
