import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { ChatPermissionEvent, ChatQuestionEvent, HarnessSettings } from "../../../../shared/ipc";
import { DEFAULT_CODE_THEME_DARK, DEFAULT_CODE_THEME_LIGHT } from "../../../../shared/codeThemes";
import { streamDisplayFromSettings } from "./toolGrouping";

export function useCodeAppearance(settings?: HarnessSettings | null) {
  const light = settings?.codeThemeLight ?? DEFAULT_CODE_THEME_LIGHT;
  const dark = settings?.codeThemeDark ?? DEFAULT_CODE_THEME_DARK;
  const lineNumbers = settings?.codeLineNumbers !== false;
  return useMemo(() => ({ light, dark, lineNumbers }), [light, dark, lineNumbers]);
}

/** 仅在提交后更新动作，挂载中的历史行使用最新会话与权限。撤下动作时控件也撤下。 */
export function useTimelineAction<A extends unknown[], R = void>(action?: (...args: A) => R) {
  const latest = useRef(action);
  useLayoutEffect(() => { latest.current = action; }, [action]);
  const stable = useCallback((...args: A) => latest.current?.(...args), []);
  return action ? stable : undefined;
}

export function useTimelineOptions(
  settings: HarnessSettings | null | undefined,
  sessionId: string | undefined,
  requests: readonly ChatPermissionEvent[] | undefined,
  question: ChatQuestionEvent | null,
) {
  const code = useCodeAppearance(settings);
  const base = useMemo(() => streamDisplayFromSettings(settings), [settings?.showThinking, settings?.showTodos,
    settings?.aggregateResponse, settings?.groupExploreTools, settings?.groupTerminalCommands,
    settings?.groupFileChanges, settings?.groupRepeatedTools]);
  const permissions = requests?.length ? requests : undefined;
  const pending = useMemo(() => {
    if (!permissions && !question?.invocationId) return;
    const display = streamDisplayFromSettings(settings, { sessionId, permissions, question });
    return display.pendingByMessage ? display : undefined;
  }, [sessionId, permissions, question, base]);
  return { code, base, pending };
}
