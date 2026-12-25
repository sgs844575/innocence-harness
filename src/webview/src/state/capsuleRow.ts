import type { ReviewFileEntry, SubagentStatus } from "../../../shared/ipc";

export type CapsuleKind = "todo" | "git" | "activity";

export interface CapsuleSpec {
  kind: CapsuleKind;
  /** activity 恒 false；窄列只折叠进程与文件变更的主文字。 */
  hideableLabel: boolean;
  /** i18n 键；组件渲染时经 t 翻译。 */
  primary: string;
  /** 本地无关的计数文本。 */
  secondary: string;
  /** i18n 键；动态参数由组件从 CapsuleInput 补齐。 */
  ariaLabel: string;
}

export interface CapsuleInput {
  todos: { done: number; total: number };
  changes?: { changedFiles: number; additions: number; deletions: number };
  runs: { running: number; finished: number; failed: number; finishedThisTurn: boolean };
}

/** 空数据整行隐藏；顺序固定为进程、文件变更、智能体。 */
export function buildCapsules(i: CapsuleInput): CapsuleSpec[] {
  const capsules: CapsuleSpec[] = [];
  if (i.todos.total > 0) {
    capsules.push({
      kind: "todo",
      hideableLabel: true,
      primary: i.todos.done >= i.todos.total ? "capsule.todo.completed" : "capsule.todo.processing",
      secondary: `${i.todos.done}/${i.todos.total}`,
      ariaLabel: "capsule.todo.aria",
    });
  }
  if ((i.changes?.changedFiles ?? 0) > 0) {
    capsules.push({
      kind: "git",
      hideableLabel: true,
      primary: "activity.filesChanged",
      secondary: `+${i.changes!.additions} −${i.changes!.deletions}`,
      ariaLabel: "activity.filesChanged",
    });
  }
  if (i.runs.running > 0) {
    capsules.push({
      kind: "activity",
      hideableLabel: false,
      primary: "capsule.activity.running",
      secondary: String(i.runs.running),
      ariaLabel: "capsule.activity.running",
    });
  } else if (i.runs.finishedThisTurn && i.runs.finished > 0) {
    capsules.push({
      kind: "activity",
      hideableLabel: false,
      primary: "activity.finished",
      secondary: String(i.runs.finished),
      ariaLabel: "activity.finished",
    });
  }
  return capsules;
}

export interface MeasuredCapsule {
  kind: CapsuleKind;
  full: number;
  min: number;
}

const CAPSULE_GAP = 8;

/** 先同时折叠 todo/git 主文字；仍放不下才请求换行。 */
export function resolveCollapse(
  m: readonly MeasuredCapsule[],
  rowWidth: number,
): { hide: Record<CapsuleKind, boolean>; wrap: boolean } {
  const hide: Record<CapsuleKind, boolean> = { todo: false, git: false, activity: false };
  if (m.length === 0) return { hide, wrap: false };
  const gap = Math.max(0, m.length - 1) * CAPSULE_GAP;
  const full = m.reduce((sum, item) => sum + item.full, gap);
  if (full <= rowWidth + 0.5) return { hide, wrap: false };
  hide.todo = m.some((item) => item.kind === "todo");
  hide.git = m.some((item) => item.kind === "git");
  const collapsed = m.reduce(
    (sum, item) => sum + (item.kind === "activity" ? item.full : item.min),
    gap,
  );
  return { hide, wrap: collapsed > rowWidth + 0.5 };
}

/** 本回合是否有终态运行结束；started/running 即使带 endedAt 也不算。 */
export function finishedThisTurn(
  runs: readonly { status: SubagentStatus; endedAt?: number }[],
  turnStartedAt: number,
): boolean {
  return runs.some(
    (run) =>
      (run.status === "completed" || run.status === "failed" || run.status === "cancelled") &&
      run.endedAt !== undefined &&
      run.endedAt >= turnStartedAt,
  );
}

/** 最近修改的文件优先；缺失 mtime 视为 0，稳定排序保留原顺序。 */
export function recentChangedFiles(f: readonly ReviewFileEntry[], limit = 5): ReviewFileEntry[] {
  // WP7 会给共享 ReviewFileEntry 加可选 mtime；WP0 先按该未来形状读取，保持本签名稳定。
  type WithMtime = ReviewFileEntry & { mtime?: number };
  return [...f]
    .sort((a, b) => ((b as WithMtime).mtime ?? 0) - ((a as WithMtime).mtime ?? 0))
    .slice(0, limit);
}
