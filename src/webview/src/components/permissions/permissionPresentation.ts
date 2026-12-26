import type { PermissionOrigin, PermissionRuleEntry, PermissionRuleErrorCode } from "../../../../shared/ipc";

export type Translate = (key: string) => string;

export function formatText(t: Translate, key: string, values: Record<string, string | number>): string {
  let text = t(key);
  for (const [name, value] of Object.entries(values)) text = text.replaceAll(`{${name}}`, String(value));
  return text;
}

/** 只解释持久化规则原文；不根据请求参数推断新规则或路径。 */
export function ruleText(t: Translate, rule: Pick<PermissionRuleEntry, "kind" | "spec">): string {
  const match = /^([^()]+)\(([\s\S]*)\)$/.exec(rule.spec);
  if (!match) return formatText(t, "permission.card.ruleOther", { spec: rule.spec });
  const tool = match[1].trim();
  const path = match[2];
  const action = tool.toLowerCase() === "read" ? "Read" : tool.toLowerCase() === "edit" ? "Edit" : tool.toLowerCase() === "write" ? "Write" : "";
  if (action) {
    const key = `permission.card.rule${action}${rule.kind === "allow" ? "Allow" : "Deny"}`;
    return formatText(t, key, { path });
  }
  return formatText(t, "permission.card.ruleOther", { spec: rule.spec });
}

export function originBadge(t: Translate, origin?: PermissionOrigin): { label: string; ids: string[] } {
  if (!origin) return { label: t("permission.card.unknownSource"), ids: [] };
  const label = t(`permission.card.origin.${origin.kind}`);
  const ids: string[] = [];
  if (origin.kind === "subagent" && origin.childId) ids.push(`childId ${origin.childId}`);
  if (origin.kind === "teammate") {
    if (origin.routeId) ids.push(`routeId ${origin.routeId}`);
    if (origin.childId) ids.push(`childId ${origin.childId}`);
  }
  if (origin.kind === "background" && origin.taskId) ids.push(`taskId ${origin.taskId}`);
  return { label, ids };
}

export function unavailableText(t: Translate, code: PermissionRuleErrorCode): string {
  if (code === "configInvalid" || code === "readFailed" || code === "writeFailed") return t(`permission.card.previewFailed.${code}`);
  const key = `permission.card.ruleUnavailable.${code}`;
  return t(key);
}

export function revokeFailureText(t: Translate, code: PermissionRuleErrorCode): string {
  switch (code) {
    case "stale": return t("permission.rules.revokeStale");
    case "expired": return t("permission.rules.revokeExpired");
    case "noWorkspace": return t("permission.rules.revokeNoWorkspace");
    case "invalid": return t("permission.rules.revokeInvalid");
    default: return t("permission.rules.revokeFailed");
  }
}
