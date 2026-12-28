import { useCallback, type Dispatch, type SetStateAction } from "react";
import type { ToolRowModel } from "../components/chat/toolRows";
import { api, hasBridge } from "../lib/ipc";
import type { DockFilePayload, DockTabInstance } from "./dockTabs";

export function useDockFiles(
  setTabs: Dispatch<SetStateAction<DockTabInstance[]>>,
  setActive: (id: string) => void,
  setOpen: (open: boolean) => void,
) {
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
    show({
      path: row.filePath,
      diff: row.diff,
      previewRef: row.previewRef,
      originalText: read && !row.previewRef ? row.resultText : undefined,
      numbered: read && !row.isError,
    });
  }, [show]);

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

  return { openDockFile, openProjectFile };
}
