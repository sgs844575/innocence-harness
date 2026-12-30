import type { SubagentRun } from "./subagentRuns";

type Text = (key: string) => string;
export interface SubagentSidebarRow {
  parentSessionId: string;
  childId: string;
  name: string;
  shortId: string;
  summary: string;
  statusLabel: string;
  phase: "queued" | "running" | "active" | "stopping";
}

export interface SubagentSource {
  sessionId: string;
  title: string;
  state: "loading" | "ready" | "error" | "gone";
  unlinked?: boolean;
  auxiliary?: boolean;
  returnToAux?: boolean;
  focusRequest?: number;
  projectTitle?: string;
  onRetry: () => void;
  onReturnAux?: () => void;
  onMain?: () => void;
  onReturn: () => void;
}

export function runName(run: Pick<SubagentRun, "displayName" | "agentType">, t: Text): string {
  return run.displayName?.trim() || run.agentType?.trim() || t("subagent.agent");
}

export function runSummary(run: Pick<SubagentRun, "description">) {
  return run.description?.trim().replace(/\s+/g, " ").slice(0, 240) || "";
}

export function runStatus(run: Pick<SubagentRun, "status" | "phase" | "stopping">, t: Text) {
  const live = run.status === "started" || run.status === "running";
  const label = !live ? run.status : run.stopping ? "stopping" : run.phase ?? "progress";
  return t("subagent." + label);
}

const suffix = (value: string) => value.replace(/[^a-z0-9]/gi, "").slice(-4).toUpperCase().padStart(4, "0");

export function runNumber(run: Pick<SubagentRun, "childId" | "shortId">) {
  return run.shortId || "#" + suffix(run.childId);
}

/** 显示用区分位仅取决于真实归属，与加载顺序或其他条目的排列无关。 */
function extraDigits(run: SubagentRun) {
  const identity = JSON.stringify([run.parentSessionId, run.childId]);
  let code = 0;
  for (let i = 0; i < identity.length; i++) code = (Math.imul(code, 31) + identity.charCodeAt(i)) >>> 0;
  // 先取低位。极端重号可继续延伸到原标识本身，不用排名代替身份。
  return code.toString(36).padStart(7, "0").toUpperCase().split("").reverse().join("") +
    Array.from(identity, c => c.codePointAt(0)!.toString(36).padStart(4, "0")).join("").toUpperCase();
}

/** 只在碰撞时延长短号。所有动作仍用完整的父会话、运行和当前调用编号。 */
export function identifyRuns(runs: readonly SubagentRun[]): SubagentRun[] {
  const seen = new Map<string, number>();
  const numbers = new Map<SubagentRun, string>();
  let pending = runs.map(run => ({ run, code: suffix(run.childId), extra: "" }));
  for (let width = 0; pending.length; width += 2) {
    seen.clear();
    for (const entry of pending) {
      if (width === 2) entry.extra = extraDigits(entry.run);
      if (width) entry.code += entry.extra.slice(width - 2, width);
      seen.set(entry.code, (seen.get(entry.code) ?? 0) + 1);
    }
    pending = pending.filter(({ run, code, extra }) => {
      if (seen.get(code)! > 1 && (!width || width < extra.length)) return true;
      numbers.set(run, "#" + code);
      return false;
    });
  }
  return runs.map(run => {
    const shortId = numbers.get(run);
    return run.shortId === shortId ? run : { ...run, shortId };
  });
}

export function liveSidebarRows(runs: readonly SubagentRun[], t: Text) {
  const rows = new Map<string, SubagentSidebarRow[]>();
  for (const run of runs) {
    if (run.status !== "started" && run.status !== "running") continue;
    const list = rows.get(run.parentSessionId) ?? [];
    list.push({
      parentSessionId: run.parentSessionId, childId: run.childId,
      name: runName(run, t), shortId: runNumber(run), summary: runSummary(run),
      statusLabel: runStatus(run, t), phase: run.stopping ? "stopping" : run.phase ?? "active",
    });
    rows.set(run.parentSessionId, list);
  }
  return rows;
}
