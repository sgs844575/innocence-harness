// 数据存储位置（常规设置）：查询当前数据根 + 迁移到新位置（守卫 → 复制应
// 用自有数据项 → 写指针文件 → 300ms 后重启生效）。数据根在启动早期解析
// （index.ts 经 userDataRoot 指针 initAppDataRoot 注入，见 appDataRoot），
// 迁移后必须重启才生效。守卫/复制/指针写入是纯 Node（可测），Electron 接
// 触点集中在重启尾段。
import { app } from "electron";
import fs from "node:fs";
import path from "node:path";
import { appDataRoot } from "./appDataRoot";
import { APP_DATA_ENTRIES, defaultDataRoot } from "./userDataRoot";
import { copyTurnReviews } from "./turnReviewMigration";
import { copyPendingInputStore } from "./pendingInputStore";
import { copyAttachmentContent } from "./pendingAttachments";
import { planAutomationMigration } from "./automationMigration";
import { planBudgetMigration } from "./budgetMigration";
import { DocumentPublicationUnknown, openDocumentFile, replaceDocumentFile, type DocumentVersion } from "./localDocumentFile";

export interface DataRootInfo {
  path: string;
  defaultPath: string;
}

export function getDataRoot(): DataRootInfo {
  return { path: appDataRoot(), defaultPath: defaultDataRoot() };
}

export type DataRootGuard = { ok: true; target: string } |
  { ok: false; error: string; reason: "same" | "nested" | "unsafe" | "readOnly" };

/** 比较用规范化：解析为绝对路径；Windows 路径大小写不敏感。 */
function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 路径包含关系：candidate 是否位于 base 之内（相等由调用方先判）。 */
function isInside(base: string, candidate: string): boolean {
  const rel = path.relative(normalizeForCompare(base), normalizeForCompare(candidate));
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/**
 * 新数据根守卫（纯函数）：非空；target = parent/.innocence；≠ 当前根且互
 * 不包含（防自复制死循环与嵌套数据根）；父目录存在且可写。
 */
export function guardDataRootTarget(parentDir: unknown, currentRoot: string): DataRootGuard {
  if (typeof parentDir !== "string" || parentDir.trim() === "") {
    return { ok: false, reason: "unsafe", error: "empty directory" };
  }
  const parent = path.resolve(parentDir.trim());
  const target = path.join(parent, ".innocence");
  if (normalizeForCompare(target) === normalizeForCompare(currentRoot)) {
    return { ok: false, reason: "same", error: "target is the current data root" };
  }
  if (isInside(currentRoot, target) || isInside(target, currentRoot)) {
    return { ok: false, reason: "nested", error: "target overlaps the current data root" };
  }
  try {
    if (!fs.statSync(parent).isDirectory()) return { ok: false, reason: "unsafe", error: "not a directory" };
  } catch {
    return { ok: false, reason: "unsafe", error: "directory does not exist" };
  }
  try {
    fs.accessSync(parent, fs.constants.W_OK);
  } catch {
    return { ok: false, reason: "readOnly", error: "directory is not writable" };
  }
  return { ok: true, target };
}

/**
 * 把当前根中的应用自有数据项复制到新根（缺项跳过；force 覆盖同名目标）。
 * 先比对两端的待处理记录，再复制同名转录，最后转移投递权并发布指针。
 */
export async function copyAppDataEntries(
  sourceRoot: string, targetRoot: string, commit?: () => void,
  copy = () => copyContents(sourceRoot, targetRoot),
): Promise<void> {
  const automation = planAutomationMigration(sourceRoot, targetRoot);
  const budget = planBudgetMigration(sourceRoot, targetRoot);
  await copyPendingInputStore(sourceRoot, targetRoot, () => automation(() => budget(commit)), copy);
}

async function copyContents(sourceRoot: string, targetRoot: string) {
  for (const entry of APP_DATA_ENTRIES) {
    if (entry === "pending-inputs" || entry === "automations.json" ||
        entry === "budgets.json" || entry === "budgets.json.ownership") continue;
    const source = path.join(sourceRoot, entry);
    if (entry === "content") {
      if (fs.lstatSync(source, { throwIfNoEntry: false })) await copyAttachmentContent(sourceRoot, targetRoot);
      continue;
    }
    if (!fs.existsSync(source)) continue;
    const target = path.join(targetRoot, entry);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    if (entry === "turn-review") {
      await copyTurnReviews(sourceRoot, targetRoot);
      continue;
    }
    await fs.promises.cp(source, target, { recursive: true, force: true });
  }
}

/** 只有确认未发布才抛错并允许退回原目录。回执不明时保留源端禁投标记。 */
export function writeDataRootPointer(
  pointerFile: string, root: string, previous: DocumentVersion = openDocumentFile(pointerFile).version,
  current?: () => boolean,
): boolean {
  try {
    replaceDocumentFile(pointerFile, previous, JSON.stringify({ root }), current);
    return true;
  } catch (error) {
    if (error instanceof DocumentPublicationUnknown) return false;
    throw error;
  }
}

/**
 * 迁移数据根：守卫失败/复制失败/指针写失败都返回 { ok: false } 且不重启
 * （原根始终可用）；成功后写指针、应答 { ok: true }，300ms 后 relaunch +
 * exit（数据根在启动早期解析，必须重启生效；延迟让 IPC 应答先回到渲染层）。
 * options.pointerFile 是测试注入缝（缺省 = 默认根下的 data-root.json）。
 */
export async function setDataRoot(
  parentDir: string,
  options?: { pointerFile?: string },
): Promise<{ ok: boolean; error?: string }> {
  const current = appDataRoot();
  const guard = guardDataRootTarget(parentDir, current);
  if (!guard.ok) return { ok: false, error: guard.error };
  try {
    let confirmed = false;
    await copyAppDataEntries(current, guard.target, () => {
      confirmed = writeDataRootPointer(options?.pointerFile ?? path.join(defaultDataRoot(), "data-root.json"), guard.target);
    });
    if (!confirmed) return { ok: false, error: "Could not confirm data root" };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
  restartForDataRoot();
  return { ok: true };
}

export function restartForDataRoot() {
  setTimeout(() => {
    app.relaunch();
    app.exit(0);
  }, 300);
}
