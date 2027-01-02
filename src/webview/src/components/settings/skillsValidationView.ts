import type { SkillValidationDiagnostic, SkillValidationRow } from "../../../../shared/skillSettingsIpc";

export type ValidationLabel = (key: string, values?: Record<string, string | number>) => string;

const FIELD_LIMITS = { name: 64, description: 1024 } as const;

export interface ValidationFieldRow {
  field: "name" | "description";
  length: number;
  limit: number;
  reason: string;
  severity?: SkillValidationDiagnostic["severity"];
}

export function skillFieldRows(row: SkillValidationRow, label: ValidationLabel): ValidationFieldRow[] {
  if (row.source === "file" || row.source === "command") return [];
  return (["name", "description"] as const).flatMap((field) => {
    const text = field === "name" ? row.name : row.description;
    if (!text) return [];
    const diagnostic = row.diagnostics.find((item) => item.code === `${field}-too-long`);
    // 展示文本可能已脱敏或截断，优先采用校验原文时记录的长度。
    const length = diagnostic?.length ?? [...text].length;
    const limit = diagnostic?.limit ?? FIELD_LIMITS[field];
    const reason = diagnostic ? diagnosticReason(diagnostic, label) : label(`diagnostic.${field}-too-long.expected`);
    return [{ field, length, limit, reason, severity: diagnostic?.severity }];
  });
}

export function skillSourceKey(source: SkillValidationRow["source"]): string {
  return `source.${source}`;
}

export function invocationLabel(row: SkillValidationRow): string | null {
  if (row.state !== "active" || !row.loadable || !row.name) return null;
  return row.diagnostics.some((item) => item.code === "invocation-unmatchable") ? null : `/${row.name}`;
}

export function diagnosticReason(diagnostic: SkillValidationDiagnostic, label: ValidationLabel): string {
  const suffix = diagnostic.length !== undefined && diagnostic.limit !== undefined
    ? ".length" : "";
  return label(`diagnostic.${diagnostic.code}${suffix}`, {
    length: diagnostic.length ?? "", limit: diagnostic.limit ?? "",
  });
}

export function skillResolution(row: SkillValidationRow, winner: SkillValidationRow | undefined, label: ValidationLabel): string {
  if (row.state === "shadowed") {
    return label("validation.shadowWhy", {
      name: winner?.name ?? row.name,
      source: winner ? label(skillSourceKey(winner.source)) : "",
    });
  }
  if (row.state === "disabled") return label(row.pluginId ? "validation.pluginOff" : "validation.deactivated");
  if (row.state === "unimported") return label("validation.foundHint");
  if (row.state === "blocked") return label("validation.blockedWhy");
  if (!invocationLabel(row)) return label("validation.mismatchInfo");
  if (row.state === "active") return label("validation.activeWhy");
  return label("validation.callable");
}

export function skillStatus(row: SkillValidationRow, label: ValidationLabel): { key: string; label: string } {
  if (row.state === "active") return { key: "active", label: label("state.active") };
  if (row.state === "blocked") return { key: "blocked", label: label("state.blocked") };
  if (row.state === "disabled") return { key: "disabled", label: label("state.disabled") };
  if (row.state === "unimported") return { key: "unimported", label: label("state.unimported") };
  return { key: "shadowed", label: label("state.shadowed") };
}

export const isManagedSkill = (row: SkillValidationRow, target: string | null): boolean =>
  !!row.managedId && (row.source === "project" ? target !== null : row.source === "user" && target === null);
