import type { AutomationDefinition } from "../../../../../shared/automationIpc";

export interface VersionRead {
  source?: AutomationDefinition;
  found: AutomationDefinition;
}

export function sameSnapshot(a: AutomationDefinition, b?: AutomationDefinition): boolean {
  return !!b && a.id === b.id && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt
    && a.latestRun?.id === b.latestRun?.id && a.latestRun?.status === b.latestRun?.status
    && a.runCount === b.runCount && a.targetUnavailable === b.targetUnavailable;
}

/** 列表的更新与编辑器的重查都可能在途。同一版本只从最新回执取得进度，不能改写当前编辑稿。 */
export function editorVersions(
  base: AutomationDefinition | undefined, item: AutomationDefinition | undefined, read?: VersionRead,
) {
  if (!base) return {};
  const listed = item?.id === base.id && item.createdAt === base.createdAt ? item : undefined;
  const unchanged = read?.source && sameSnapshot(read.source, listed);
  const fresh = read && (!listed || read.found.updatedAt > listed.updatedAt ||
    (read.found.updatedAt === listed.updatedAt && (unchanged || (read.found.runCount ?? 0) > (listed.runCount ?? 0))));
  const current = fresh ? read.found : listed;
  if (current && current.updatedAt > base.updatedAt) return { live: base, latest: current };
  if (!current || current.updatedAt < base.updatedAt) return { live: base };
  return {
    live: { ...base, latestRun: current.latestRun, runCount: current.runCount, targetUnavailable: current.targetUnavailable },
  };
}
