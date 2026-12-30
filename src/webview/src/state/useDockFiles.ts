import { useCallback, useLayoutEffect, useState, type Dispatch, type SetStateAction } from "react";
import type { ToolRowModel } from "../components/chat/toolRows";
import { api, hasBridge } from "../lib/ipc";
import type { DockFilePayload, DockTabInstance } from "./dockTabs";

interface DockContext {
  sessionId: string | null;
  activeTabId: string | null;
  tabs: DockTabInstance[];
  open: boolean;
}

interface ToolOrigin {
  file: DockFilePayload;
  tab: DockTabInstance | undefined;
  sessionId: string | null;
  trigger: HTMLElement | null;
  open: boolean;
}

export function useDockFiles(
  setTabs: Dispatch<SetStateAction<DockTabInstance[]>>,
  setActive: (id: string | null) => void,
  setOpen: (open: boolean) => void,
  context?: DockContext,
) {
  const [origin, setOrigin] = useState<ToolOrigin>();
  const active = context?.tabs.find(tab => tab.id === context.activeTabId);
  const back = origin && context?.open && context.sessionId === origin.sessionId && active?.file === origin.file
    && (!origin.tab || context.tabs.includes(origin.tab)) ? origin : undefined;
  useLayoutEffect(() => {
    if (origin && !back) setOrigin(undefined);
  }, [origin, back]);

  // 只保留当前文件预览的返回点。切换会话、重开别的文件或关闭来源标签后立即失效。
  const returnToTool = back && (() => {
    setOrigin(undefined);
    setActive(back.tab?.id ?? null);
    setOpen(back.open);
    requestAnimationFrame(() => {
      const trigger = back.trigger;
      if (!trigger?.isConnected || trigger.closest("[hidden], [inert], .hidden")) return;
      trigger.focus({ preventScroll: true });
      trigger.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    });
  });

  const show = useCallback((file: DockFilePayload) => {
    const id = `file:${file.path}`;
    setOpen(true);
    setTabs((tabs) => tabs.some((tab) => tab.id === id)
      ? tabs.map((tab) => tab.id === id ? { ...tab, file } : tab)
      : [...tabs, { id, kind: "file", file, createdAt: Date.now() }]);
    setActive(id);
  }, [setTabs, setActive, setOpen]);

  // 会话按当时的结果预览，既不重读磁盘，也不会因权限拒绝而另走文件树入口。
  const openDockFile = useCallback((row: ToolRowModel) => {
    if (!row.filePath) return;
    const read = row.verbKey === "tool.verb.read";
    const file: DockFilePayload = {
      path: row.filePath,
      diff: row.diff,
      previewRef: row.previewRef,
      originalText: read && !row.previewRef ? row.resultText : undefined,
      numbered: read && !row.isError,
    };
    if (context) {
      const trigger = document.activeElement;
      setOrigin({
        file, sessionId: context.sessionId, open: context.open,
        tab: active?.id === "file:" + file.path ? undefined : active,
        trigger: trigger instanceof HTMLElement && trigger.closest("[data-row-key]") ? trigger : null,
      });
    }
    show(file);
  }, [show, context?.sessionId, context?.open, active]);

  const openProjectFile = useCallback((root: string, rel: string) => {
    if (!hasBridge()) return;
    const path = `${root.replace(/[\\/]+$/, "")}/${rel}`;
    const pending: DockFilePayload = { path, status: "loading" };
    show(pending);
    // 切换或关闭标签时，迟到的响应不能抢焦点，也不能覆盖较新的快照。
    const finish = (file: DockFilePayload) => setTabs((tabs) =>
      tabs.map((tab) => tab.file === pending ? { ...tab, file } : tab));
    void api.readWorkspaceFile(root, rel).then((result) => {
      if (result.previewRef !== undefined) finish({ path, previewRef: result.previewRef });
      else if (result.binary) finish({ path, status: "unsupported" });
      else finish({ path, originalText: result.content });
    }).catch(() => finish({ path, status: "failed" }));
  }, [show, setTabs]);

  return { openDockFile, openProjectFile, returnToTool, behindFile: back?.tab?.kind === "subagents" };
}
