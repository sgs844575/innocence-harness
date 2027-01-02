// dock 辅助对话页：独立 aux 会话的完整聊天面（消息时间线 + 权限卡 + Composer），
// 复用主聊天的流式 hook 与组件；会话由 dock 标签持有（aux 标记，不进侧边栏）。
import { useCallback, useEffect, useRef } from "react";
import type { HarnessSettings } from "../../../shared/ipc";
import { useChatStream } from "../state/useChatStream";
import type { PermissionRequestLifecycle } from "../state/permissionRequestLifecycle";
import type { TaskRowClue } from "../state/subagentRuns";
import { TimelineMessages } from "./chat/TimelineMessages";
import type { ComposerDrafts } from "../state/composerDrafts";
import { useRequestSurface } from "./pendingRequests/cards/useRequestSurface";
import { Composer } from "./Composer";
import { HistoryRecoveryNotice, useHistoryControls } from "./chat/HistoryRecoveryNotice";
import type { ToolRowModel } from "./chat/toolRows";
import { useTimelineAction, useTimelineOptions } from "./chat/useTimelineOptions";
import { wheelStartsNestedScroll } from "./chat/useTimelineScroll";
import { activeModelVision } from "../lib/modelVision";

interface Props {
  t: (key: string) => string;
  /** 该标签绑定的 aux 会话 id（创建标签时即建）。 */
  sessionId: string;
  onOpenFile?: (row: ToolRowModel) => void;
  onOpenSubagent?: (clue: TaskRowClue) => void;
  permissionLifecycle?: PermissionRequestLifecycle;
  composerDrafts?: ComposerDrafts;
  settings: HarnessSettings | null;
  onPatchSettings: (patch: Partial<HarnessSettings>) => void;
  onManageModels?: () => void;
  onError: (message: string) => void;
}

export function AuxChatView({ t, sessionId, onOpenSubagent, onOpenFile, permissionLifecycle, composerDrafts, settings, onPatchSettings, onManageModels, onError }: Props): React.JSX.Element {
  const chat = useChatStream({
    t,
    activeId: sessionId,
    permissionLifecycle,
    ensureSessionForSend: () => Promise.resolve(sessionId),
    onError: (kind, detail) => onError(detail ?? t(kind === "createSession" ? "chat.error.createSession" : "chat.error.sendFailed")),
  });
  const waiting = useRequestSurface({
    t, surface: "aux", sessionId, historyLoading: chat.historyLoading, onReplayRequest: chat.replayRequest,
    pendingPermissions: chat.pendingPermissions, question: chat.question, permissionNotes: chat.permissionNotes,
    permissionDenialOpen: chat.permissionDenialOpen, onPermissionNote: chat.setPermissionNote,
    onPermissionDenialOpen: chat.setPermissionDenialOpen, onPermissionRespond: chat.respondPermission,
    onQuestionRespond: chat.respondQuestion,
  });
  const scrollRef = useRef<HTMLDivElement>(null);
  const history = useHistoryControls(t, chat.historyLoading, chat.historyRecovery);
  const pinnedRef = useRef(true);
  const sessionRef = useRef(sessionId);
  const lastScrollTop = useRef(0);
  const touchY = useRef(0);
  // 方向感知钉底（同主时间线规则）：用户上滚 >48px 释放，否则新内容保持贴底。
  useEffect(() => {
    if (sessionRef.current !== sessionId) {
      sessionRef.current = sessionId;
      pinnedRef.current = true;
      lastScrollTop.current = 0;
    }
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [chat.messages, sessionId]);
  const release = useCallback(() => {
    const el = scrollRef.current;
    if (el && el.scrollHeight > el.clientHeight) pinnedRef.current = false;
  }, []);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const wentUp = el.scrollTop < lastScrollTop.current;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    lastScrollTop.current = el.scrollTop;
    if (wentUp && !atBottom) release();
    if (atBottom) pinnedRef.current = true;
  }, [release]);
  const onScrollIntent = useCallback((event: React.WheelEvent<HTMLDivElement> | React.TouchEvent<HTMLDivElement>) => {
    if (event.nativeEvent.defaultPrevented) return;
    if ("deltaY" in event) {
      if (event.deltaY < 0 && !wheelStartsNestedScroll(event.target, event.currentTarget, event.deltaY)) release();
      return;
    }
    const touch = event.changedTouches[0];
    if (touch && touch.clientY > touchY.current) release();
  }, [release]);
  const onTouchStart = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0];
    if (touch) touchY.current = touch.clientY;
  }, []);
  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.target instanceof Element && event.target.closest(
      "input, textarea, select, [contenteditable='true'], [role='textbox'], [role='button'], [role='menuitem'], [role='tab'], [role='switch'], [role='combobox'], [role='slider'], [role='spinbutton']",
    )) return;
    // 空格在原生激活元素上属于控件操作，方向键和翻页键仍按时间线滚动处理。
    if (event.key === " " && event.target instanceof Element && event.target.closest("button, a[href], summary")) return;
    if (event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home" || (event.key === " " && event.shiftKey)) release();
    else if (event.currentTarget.scrollHeight - event.currentTarget.scrollTop - event.currentTarget.clientHeight < 48
      && (event.key === "ArrowDown" || event.key === "PageDown" || event.key === "End" || (event.key === " " && !event.shiftKey))) pinnedRef.current = true;
  }, [release]);
  const follow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = true;
    el.scrollTop = el.scrollHeight;
  }, []);
  const { code, base, pending } = useTimelineOptions(settings, sessionId, chat.pendingPermissions, chat.question);
  const file = useTimelineAction(onOpenFile);
  const agent = useTimelineAction(onOpenSubagent);
  return (
    <div data-testid="aux-chat" className="flex min-h-0 flex-1 flex-col">
      {waiting.header}
      <div ref={scrollRef} onScroll={onScroll} onWheel={onScrollIntent} onTouchStart={onTouchStart}
        onTouchMove={onScrollIntent} onKeyDown={onKeyDown} onFocusCapture={event => {
          if (event.target.closest('[data-row-key][data-located="true"], [data-testid="tool-row-file"]')) pinnedRef.current = false;
        }} className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="space-y-5 px-3 py-4">
          <HistoryRecoveryNotice key={sessionId} {...history.notice}>
            <TimelineMessages t={t} sessionId={sessionId} messages={chat.messages} code={code}
              base={base} pending={pending} onOpenFile={file} onOpenSubagent={agent} />
          </HistoryRecoveryNotice>
        </div>
      </div>
      {waiting.cards}
      <div className="shrink-0 px-3 pb-3">
        <Composer
          key={sessionId}
          {...history.composer}
          composerDrafts={composerDrafts}
          sessionId={sessionId}
          t={t}
          mode="existing"
          streaming={chat.streaming}
          settings={settings}
          onPatchSettings={onPatchSettings}
          onSend={(text, attachments) => { follow(); return chat.send(text, attachments); }}
          onStop={() => void chat.stop()}
          workspaceRoot={settings?.workspaceRoot ?? ""}
          onManageModels={onManageModels}
          visionSupported={activeModelVision(settings)}
        />
      </div>
    </div>
  );
}
