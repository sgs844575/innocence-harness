import { useEffect, useId, useMemo, useRef, useState, type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction } from "react";
import type { SuggestRow } from "./ComposerSuggest";
import { applySuggestion, detectSuggestToken, filterFileItems, filterSkillItems } from "./suggest";
import { useSkillCatalog, useWorkspaceFileList } from "./useSuggestData";

interface Options {
  value: string;
  caret: number;
  setValue: Dispatch<SetStateAction<string>>;
  setCaret: Dispatch<SetStateAction<number>>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  workspaceRoot: string;
  onSubmit: () => void;
}

/** @ 文件 / / 技能补全：token 检测、活动行、键盘路由与 Esc 语义。 */
export function useSuggestState({
  value,
  caret,
  setValue,
  setCaret,
  textareaRef,
  workspaceRoot,
  onSubmit,
}: Options) {
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const listboxId = useId();

  const token = useMemo(() => detectSuggestToken(value, caret), [value, caret]);
  const kind = token?.kind;
  const suggestOpen = token !== null && !dismissed;
  const skills = useSkillCatalog(suggestOpen && kind === "slash", workspaceRoot);
  const files = useWorkspaceFileList(suggestOpen && kind === "at", workspaceRoot);

  const rows = useMemo<SuggestRow[]>(() => {
    if (!token) return [];
    if (token.kind === "slash") {
      return filterSkillItems(skills.items, token.query).map((skill) => ({
        key: skill.name,
        title: `/${skill.name}`,
        sub: skill.description,
        insert: skill.name,
      }));
    }
    return filterFileItems(files.items, token.query).map((file) => ({
      key: file.path,
      title: file.name,
      sub: file.dir,
      insert: file.path,
    }));
  }, [token, skills.items, files.items]);

  // token 变更（种类/位置/过滤词）重置活动行；行数收缩时读侧钳制。
  useEffect(() => {
    setActiveIndex(0);
  }, [kind, token?.start, token?.query]);
  // Esc 关闭只对当前 token 生效：换 token（种类/起点变化，含归零后新起）即复位。
  const tokenKey = token === null ? null : `${token.kind}:${token.start}`;
  const prevTokenKey = useRef<string | null>(null);
  useEffect(() => {
    if (tokenKey !== prevTokenKey.current) {
      prevTokenKey.current = tokenKey;
      setDismissed(false);
    }
  }, [tokenKey]);
  const active = Math.min(activeIndex, Math.max(rows.length - 1, 0));

  const accept = (index: number): void => {
    if (!token) return;
    const row = rows[index];
    if (!row) return;
    const next = applySuggestion(value, token, `${token.kind === "slash" ? "/" : "@"}${row.insert} `);
    setValue(next.value);
    setCaret(next.caret);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.caret, next.caret);
      }
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // 补全弹层键盘路由（IME 组合中不拦——Enter 属于候选确认）。
    if (suggestOpen && !event.nativeEvent.isComposing) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (rows.length > 0) {
          event.preventDefault();
          const delta = event.key === "ArrowDown" ? 1 : -1;
          setActiveIndex((active + delta + rows.length) % rows.length);
        }
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && rows.length > 0) {
        event.preventDefault();
        accept(active);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissed(true);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      onSubmit();
    }
  };

  // 「+」菜单：把 @ / / 前导符写入输入框并聚焦；显式意图必解除 Esc 关闭。
  const insertPrefix = (prefix: string): void => {
    setValue((current) => (current.startsWith(prefix) ? current : `${prefix}${current}`));
    setCaret(prefix.length);
    setDismissed(false);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(prefix.length, prefix.length);
      }
    });
  };

  const closeSuggest = (): void => setDismissed(true);

  return {
    token,
    suggestOpen,
    rows,
    active,
    setActiveIndex,
    listboxId,
    loading: token?.kind === "slash" ? skills.loading : files.loading,
    noWorkspace: workspaceRoot.trim() === "",
    accept,
    onKeyDown,
    insertPrefix,
    closeSuggest,
  };
}
