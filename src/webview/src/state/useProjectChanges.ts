// 项目根级未提交增删数：按根缓存、同根在途去重、最多两个 git 请求在途。
// 只在根集合或刷新信号变化时工作；失败静默落空，不轮询也不自动重试。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, hasBridge } from "../lib/ipc";

export interface ProjectChangeStats {
  additions: number;
  deletions: number;
}

export type ProjectChanges = Readonly<Record<string, ProjectChangeStats | undefined>>;
export type ProjectChangesLoader = (root: string) => Promise<ProjectChangeStats | null>;

const defaultLoader: ProjectChangesLoader = (root) => {
  if (!hasBridge() || root === "") return Promise.resolve(null);
  try {
    return Promise.resolve(api.workspaceGitChanges(root)).then((changes) =>
      changes ? { additions: changes.additions, deletions: changes.deletions } : null,
    );
  } catch {
    return Promise.resolve(null);
  }
};

interface InFlightRequest {
  cancelled: boolean;
  started: boolean;
}

export function useProjectChanges(
  roots: readonly string[],
  refreshTick: unknown,
  loadChanges: ProjectChangesLoader = defaultLoader,
): ProjectChanges {
  const normalizedRoots = useMemo(
    () => [...new Set(roots.map((root) => root.trim()).filter((root) => root !== ""))].sort(),
    [roots],
  );
  const rootsKey = normalizedRoots.join("\u0000");
  const rootsRef = useRef<ReadonlySet<string>>(new Set(normalizedRoots));
  rootsRef.current = new Set(normalizedRoots);
  const loadRef = useRef(loadChanges);
  loadRef.current = loadChanges;
  const cacheRef = useRef(new Map<string, ProjectChangeStats | undefined>());
  const inFlightRef = useRef(new Map<string, InFlightRequest>());
  const queueRef = useRef<string[]>([]);
  const activeRef = useRef(0);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const previousRootsKeyRef = useRef<string | null>(null);
  const previousTickRef = useRef<unknown>(undefined);
  const [changes, setChanges] = useState<ProjectChanges>({});

  const publish = useCallback(() => {
    if (!mountedRef.current) return;
    const next: Record<string, ProjectChangeStats | undefined> = {};
    for (const root of rootsRef.current) next[root] = cacheRef.current.get(root);
    setChanges(next);
  }, []);

  const pumpRef = useRef<() => void>(() => {});
  const pump = useCallback(() => {
    while (mountedRef.current && activeRef.current < 2 && queueRef.current.length > 0) {
      const root = queueRef.current.shift()!;
      const task = inFlightRef.current.get(root);
      if (!task || task.cancelled) {
        inFlightRef.current.delete(root);
        continue;
      }
      task.started = true;
      activeRef.current += 1;
      const generation = generationRef.current;
      void Promise.resolve()
        .then(() => loadRef.current(root))
        .then(
          (stats) => {
            if (task.cancelled || !mountedRef.current || !rootsRef.current.has(root)) return;
            cacheRef.current.set(root, stats ?? undefined);
            publish();
          },
          () => {
            if (task.cancelled || !mountedRef.current || !rootsRef.current.has(root)) return;
            cacheRef.current.set(root, undefined);
            publish();
          },
        )
        .finally(() => {
          if (generation !== generationRef.current) return;
          if (inFlightRef.current.get(root) === task) inFlightRef.current.delete(root);
          activeRef.current = Math.max(0, activeRef.current - 1);
          pumpRef.current();
        });
    }
  }, [publish]);
  pumpRef.current = pump;

  useEffect(() => {
    mountedRef.current = true;
    generationRef.current += 1;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      for (const task of inFlightRef.current.values()) task.cancelled = true;
      inFlightRef.current.clear();
      queueRef.current = [];
      activeRef.current = 0;
    };
  }, []);

  useEffect(() => {
    const rootSet = rootsRef.current;
    const rootsChanged = previousRootsKeyRef.current !== rootsKey;
    const tickChanged = previousTickRef.current !== refreshTick;
    previousRootsKeyRef.current = rootsKey;
    previousTickRef.current = refreshTick;
    for (const [root, task] of inFlightRef.current) {
      if (rootSet.has(root)) continue;
      task.cancelled = true;
      inFlightRef.current.delete(root);
    }
    queueRef.current = queueRef.current.filter((root) => rootSet.has(root) && inFlightRef.current.has(root));
    for (const root of cacheRef.current.keys()) {
      if (!rootSet.has(root)) cacheRef.current.delete(root);
    }
    for (const root of normalizedRoots) {
      if (inFlightRef.current.has(root)) continue;
      // 仅根集合变化时保留已有缓存；显式刷新信号则重取全部根。
      if (rootsChanged && !tickChanged && cacheRef.current.has(root)) continue;
      inFlightRef.current.set(root, { cancelled: false, started: false });
      queueRef.current.push(root);
    }
    publish();
    pump();
  }, [rootsKey, refreshTick, publish, pump]);

  return changes;
}
