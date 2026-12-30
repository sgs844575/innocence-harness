import { useCallback, useEffect, useRef, useState } from "react";
import { createComposerDrafts, type ComposerDrafts } from "../../state/composerDrafts";
import type { WorkbenchMeta } from "../../../../shared/workbenchIpc";
import type { ComposerDraft } from "../Composer";

export type LandingSource = "chat" | "workbench" | "skill";
export const landingOwner = (source: LandingSource, project: string, fallback?: string) =>
  JSON.stringify([source, project.trim(), project.trim() ? "" : fallback?.trim() ?? ""]);

// 首次创建可能附带任务说明，再次编辑只带工作台本身。删除后复用目录的工作台拥有不同创建时间。
const workbenchId = ({ dir, id, createdAt }: WorkbenchMeta) => JSON.stringify([dir, id, createdAt]);

interface Launch {
  source: Exclude<LandingSource, "chat">;
  identity: string;
  store: ComposerDrafts;
}

/** 未发送的附件只随原项目和原入口恢复，新的预填任务不继承上次任务的内容。 */
export function useLandingInput(visible: boolean, defaultRoot?: string) {
  // 首次设置读取前就可输入，让初始草稿继续归属首个默认项目。此后切换（含清空）单独保存。
  const initialRoot = useRef(defaultRoot);
  if (initialRoot.current === undefined) initialRoot.current = defaultRoot;
  const fallback = defaultRoot === undefined || defaultRoot === initialRoot.current ? "" : JSON.stringify([defaultRoot]);
  const chats = useRef<ComposerDrafts | undefined>(undefined);
  if (visible && !chats.current) chats.current = createComposerDrafts();
  const suspended = useRef(new Map<string, Launch>());
  const latest = useRef(new Map<string, string>());
  const [external, select] = useState<Launch>();
  const [draft, setDraft] = useState<ComposerDraft>();
  // 项目默认入口只指向最近一次中断，指定入口则取回对应任务的独立草稿。
  const suspend = (project: string) => {
    const key = landingOwner("chat", project, fallback);
    if (!external) {
      latest.current.delete(key);
      return;
    }
    const task = JSON.stringify([key, external.identity]);
    suspended.current.set(task, external);
    latest.current.set(key, task);
  };
  const take = useCallback((key: string, task: string | undefined) => {
    if (!task) return;
    const previous = suspended.current.get(task);
    suspended.current.delete(task);
    if (latest.current.get(key) === task) latest.current.delete(key);
    return previous;
  }, []);
  const forgetWorkbench = useCallback((item: WorkbenchMeta) => {
    const id = workbenchId(item);
    for (const [task, launch] of suspended.current) {
      if (launch.identity === id) suspended.current.delete(task);
    }
    for (const [key, task] of latest.current) {
      if (!suspended.current.has(task)) latest.current.delete(key);
    }
    select(launch => launch?.identity === id ? undefined : launch);
  }, []);
  const prepare = useCallback((source: LandingSource, project = "", text?: string, item?: WorkbenchMeta) => {
    const key = landingOwner("chat", project, fallback);
    const identity = item ? workbenchId(item) : JSON.stringify([source, text]);
    const previous = take(key, JSON.stringify([key, identity]));
    select(previous ?? (source === "chat" ? undefined : { source, identity, store: createComposerDrafts() }));
    setDraft(!previous && text ? { text, nonce: Date.now() } : undefined);
  }, [fallback, take]);
  const resume = useCallback((project: string) => {
    const key = landingOwner("chat", project, fallback);
    select(take(key, latest.current.get(key)));
    setDraft(undefined);
  }, [fallback, take]);

  // 建议只注入一次，重新打开时读取输入框最后保存的内容。
  useEffect(() => {
    if (visible && draft) setDraft(undefined);
  }, [visible, draft]);
  return {
    prepare, suspend, resume, forgetWorkbench,
    props: {
      draftFallback: fallback,
      draft, draftSource: external?.source ?? "chat" as const, composerDrafts: external?.store ?? chats.current,
      onQuickPick: (text: string) => setDraft({ text, nonce: Date.now() }),
    },
  };
}
