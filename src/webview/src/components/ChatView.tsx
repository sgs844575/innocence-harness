// 会话页：消息时间线 + 左缘虚线刻度 + 输入卡上方活动胶囊行 + 底部输入卡；
// 中断的末条助手消息带「继续」图标钮；上滚脱离贴底时出回到底部钮；发送即回贴底。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import type { AttachmentPart, ChatMessage, ChatContextUsageSnapshot, ChatPermissionEvent, ChatQuestionEvent, ChatQuestionResponse, HarnessSettings, PermissionChoice, PermissionResponseOptions, PermissionResult, SessionCostEstimate, TurnCostEstimate } from "../../../shared/ipc";
import { AutomationRunHeader } from "./automation/navigation/AutomationRunHeader";
import type { AutomationOrigin } from "./automation/navigation/useAutomationNavigation";
import { MessageItem } from "./MessageItem";
import type { OpenTurnReview } from "../state/useTurnReview";
import { Composer } from "./Composer";
import { PermissionCard } from "./PermissionCard";
import { QuestionCard } from "./QuestionCard";
import { CapsuleRow, type CapsuleRowProps } from "./capsule/CapsuleRow";
import { ChatDashes } from "./chat/ChatDashes";
import { WaitingRow } from "./chat/WaitingRow";
import { SessionCostCard } from "./chat/SessionCostCard";
import { useChatBudget } from "./budget/chat/useChatBudget";
import { projectChatCost } from "./chat/costPresentation";
import { EmptyChat, ForkProgress } from "./chat/ForkNotice";
import { HistoryRecoveryNotice, useHistoryControls } from "./chat/HistoryRecoveryNotice";
import { PendingRecovery } from "./pendingRecovery/PendingRecovery";
import type { HistoryRecovery } from "../state/useChatHistory";
import type { ComposerDrafts } from "../state/composerDrafts";
import { streamDisplayFromSettings } from "./chat/toolGrouping";
import { activeModelVision } from "../lib/modelVision";
import type { ToolRowModel } from "./chat/toolRows";
import type { TaskRowClue } from "../state/subagentRuns";
import { DEFAULT_CODE_THEME_DARK, DEFAULT_CODE_THEME_LIGHT } from "../../../shared/codeThemes";

// 内容列宽度：默认 896px（max-w-4xl）；宽窗分档放宽，最大化时不显窄——
// 视口 ≥1280 放宽到 1024（5xl），≥1536 放宽到 1152（6xl）。三处共用保持一致。
const columnClass = "mx-auto w-full max-w-4xl xl:max-w-5xl 2xl:max-w-6xl";

interface Props {
  t: (key: string) => string;
  messages: ChatMessage[];
  historyLoading?: boolean;
  historyRecovery?: HistoryRecovery;
  sessionId?: string;
  sessionTitle?: string;
  composerDrafts?: ComposerDrafts;
  onForkMessage?: (messageId: string) => void;
  forkPending?: boolean;
  forkInProgress?: boolean;
  streaming: boolean;
  permission?: ChatPermissionEvent | null;
  /** 待处理队列是事实来源；缺省时兼容只传 permission 的旧调用方。 */
  pendingPermissions?: ChatPermissionEvent[];
  permissionNotes?: Record<string, string>;
  permissionDenialOpen?: Record<string, boolean>;
  onPermissionNote?: (requestId: string, note: string) => void;
  onPermissionDenialOpen?: (requestId: string, open: boolean) => void;
  question: ChatQuestionEvent | null;
  settings: HarnessSettings | null;
  onPatchSettings: (patch: Partial<HarnessSettings>) => void;
  onSend: (text: string, attachments: AttachmentPart[]) => void | Promise<void>;
  /** 会话项目根（输入卡 @ 文件补全数据源）。 */
  workspaceRoot?: string;
  /** 编辑重发（替换语义）：截断 messageId 起的消息并以新文本重开一轮。 */
  onEditResend: (messageId: string, text: string) => void;
  onStop: () => void;
  onPermissionRespond: (requestId: string, choice: PermissionChoice, options?: PermissionResponseOptions) => void | Promise<void | PermissionResult>;
  /** 询问卡作答（null = 跳过）。 */
  onQuestionRespond: (requestId: string, response: ChatQuestionResponse) => void;
  /** 输入卡上方活动胶囊行的视图模型；明细由 App 计算后透传。 */
  activity: CapsuleRowProps["input"];
  runsDetail: CapsuleRowProps["runsDetail"];
  filesDetail?: CapsuleRowProps["filesDetail"];
  todosDetail?: CapsuleRowProps["todosDetail"];
  turnStartedAt: number;
  onOpenDockTab: CapsuleRowProps["onOpenDockTab"];
  onCancelRun?: CapsuleRowProps["onCancelRun"];
  onManageModels?: () => void;
  /** 子代理工具行：在右侧面板中查看该次运行（载荷含关联键/标题/结果文本，
   *  无法唯一确定时落归档列表）。 */
  onOpenSubagent?: (clue: TaskRowClue) => void;
  /** 文件工具行：文件簇点击在右侧 dock 打开文件标签。 */
  onOpenFile?: (row: ToolRowModel) => void;
  onReviewTurn?: OpenTurnReview;
  automationOrigin?: AutomationOrigin;
  /** 上次待审批的文件修改经单次核对并实际写入后刷新工作区。 */
  onRecoveryApplied?: () => void;
  /** 底部终端面板（顶栏终端钮开合；挂在输入卡之后，聊天列全宽）。 */
  terminalPanel?: React.ReactNode;
  /** 上下文容量快照（App 从 useChatStream 透传；输入卡常显环 + 明细弹层）。 */
  contextUsage?: ChatContextUsageSnapshot | null;
  /** 主会话费用估算；缺省保持旧时间线，不推断缺失用量或价格。 */
  cost?: SessionCostEstimate;
  /** 分叉会话的空估算使用复制上下文说明；普通会话首轮不显示估算卡。 */
  isFork?: boolean;
  /** 编辑某一轮的单价；回传该轮原始估算，由宿主定位到精确模型配置。 */
  onEditCost?: (turn: TurnCostEstimate) => void;
}

export function ChatView({
  t,
  messages,
  historyLoading,
  historyRecovery,
  sessionId,
  sessionTitle,
  composerDrafts,
  onForkMessage,
  forkPending,
  forkInProgress,
  streaming,
  permission,
  pendingPermissions,
  permissionNotes = {},
  permissionDenialOpen = {},
  onPermissionNote,
  onPermissionDenialOpen,
  question,
  settings,
  onPatchSettings,
  onSend,
  workspaceRoot = "",
  onEditResend,
  onStop,
  onPermissionRespond,
  onQuestionRespond,
  activity,
  runsDetail,
  filesDetail,
  todosDetail,
  turnStartedAt,
  onOpenDockTab,
  onCancelRun,
  onManageModels,
  onOpenSubagent,
  onOpenFile,
  onReviewTurn,
  automationOrigin,
  onRecoveryApplied,
  terminalPanel,
  contextUsage,
  cost,
  isFork = false,
  onEditCost,
}: Props): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const history = useHistoryControls(t, historyLoading, historyRecovery);
  // 贴底策略：用户上滚（scrollTop 减小）→ 暂停跟随；回到底部（距底 <48px）→ 恢复。
  const [pinned, setPinned] = useState(true);
  const lastScrollTop = useRef(0);
  const [scrollFraction, setScrollFraction] = useState(0);
  const requests = pendingPermissions ?? (permission ? [permission] : []);
  const hasPermission = requests.length > 0;

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    const wentUp = el.scrollTop < lastScrollTop.current;
    lastScrollTop.current = el.scrollTop;
    if (wentUp && !atBottom) setPinned(false);
    else if (atBottom) setPinned(true);
    const range = el.scrollHeight - el.clientHeight;
    setScrollFraction(range > 0 ? Math.min(1, Math.max(0, el.scrollTop / range)) : 0);
  };

  const seekTo = (fraction: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const range = el.scrollHeight - el.clientHeight;
    el.scrollTo({ top: fraction * range, behavior: "smooth" });
  };

  // 贴底滚动直达内容真底部（scrollHeight 含列的 pb-8；scrollIntoView 依赖
  // 锚点位置，曾被列 padding 截留 32px）。pinnedRef 供 ResizeObserver 闭包读取。
  const scrollToBottom = (behavior: ScrollBehavior) => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior });
  };
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;

  const selectedReply = useRef<HTMLDivElement>(null);
  const positioned = useRef<object | undefined>(undefined);
  const destination = automationOrigin?.target;
  const linkedReply = destination?.kind === "turn" && destination.sessionId === sessionId ? destination : undefined;
  const anchor = automationOrigin?.anchor ?? linkedReply;
  useLayoutEffect(() => {
    const reply = selectedReply.current;
    if (!linkedReply || !reply || positioned.current === anchor) return;
    positioned.current = anchor;
    // 定位一次即可。随后用户仍能自由滚动，发送新消息恢复跟随。
    reply.scrollIntoView?.({ behavior: "instant", block: "start", inline: "nearest" });
    const scroll = scrollRef.current;
    pinnedRef.current = !!scroll && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48;
    setPinned(pinnedRef.current);
    if (automationOrigin?.focus) reply.focus({ preventScroll: true });
  }, [linkedReply, anchor, automationOrigin?.focus]);

  useEffect(() => {
    if (!pinned || !pinnedRef.current) return;
    // 流式期间瞬时贴底：smooth 动画追不上持续增长的内容。
    scrollToBottom(streaming ? "auto" : "smooth");
  }, [messages, pinned, streaming]);

  // 不改变 messages 引用的高度增长（异步代码高亮、等待行显隐等）同样跟随到底。
  useEffect(() => {
    const column = scrollRef.current?.firstElementChild;
    if (!column || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) scrollToBottom("auto");
    });
    observer.observe(column);
    return () => observer.disconnect();
  }, []);

  // 只有最后一条消息本身是中断回复才可续跑。分叉切口之前的历史没有完成元数据。
  const last = messages.at(-1);
  const showContinue = !streaming && !hasPermission && !question && last?.role === "assistant"
    && last.streaming !== true && last.completion == null;
  const latestUserId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.role === "user") return messages[i]!.id;
    }
    return null;
  }, [messages]);

  // 发送（含「继续」）一律回到贴底跟随；编辑重发同样回贴底。返回发送结果
  // （拒绝时输入卡据此恢复草稿）。
  const handleSend = (text: string, attachments: AttachmentPart[] = []): void | Promise<void> => {
    setPinned(true);
    requestAnimationFrame(() => scrollToBottom("auto"));
    return onSend(text, attachments);
  };

  const handleEditResend = (messageId: string, text: string): void => {
    setPinned(true);
    requestAnimationFrame(() => scrollToBottom("auto"));
    onEditResend(messageId, text);
  };

  // 外观设置 → 代码块高亮主题对与行号开关。
  const codeAppearance = {
    light: settings?.codeThemeLight ?? DEFAULT_CODE_THEME_LIGHT,
    dark: settings?.codeThemeDark ?? DEFAULT_CODE_THEME_DARK,
    lineNumbers: settings?.codeLineNumbers !== false,
  };
  // 消息流显示开关（思考/todo/工具分组）。
  const streamDisplay = streamDisplayFromSettings(settings);
  const { byMessage: costByMessage, summary: sessionCost } = useMemo(
    () => projectChatCost(messages, cost, isFork),
    [messages, cost, isFork],
  );
  const costCardRef = useRef<HTMLElement>(null);
  const budget = useChatBudget(t, sessionId, sessionTitle, onManageModels);
  let completedTurns = 0;
  const showEmpty = Boolean(sessionId || isFork) && !historyLoading && !historyRecovery && !streaming && messages.length === 0 && !hasPermission && !question;

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      {automationOrigin && <AutomationRunHeader t={t} origin={automationOrigin} />}
      <div className="relative min-h-0 flex-1">
        {!historyRecovery && messages.length > 0 && (
          <div className="absolute left-[12px] top-1/2 z-[5] -translate-y-1/2">
            <ChatDashes fraction={scrollFraction} onSeek={seekTo} />
          </div>
        )}
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="scrollbar-thin h-full min-w-0 overflow-y-auto"
          style={{ paddingLeft: 24, paddingRight: 24 }}
        >
          <div data-testid="chat-timeline" className={`${columnClass} ${showEmpty ? "h-full" : "pb-8"}`}>
            {showEmpty && <EmptyChat t={t} noNewCalls={isFork && cost?.totalTurns === 0} />}
            {/* 首内容顶部留白 24px；右上浮动胶囊已退场，不再为它预留避让空间。 */}
            <div className={showEmpty ? "hidden" : "space-y-5 pt-6"}>
              <HistoryRecoveryNotice key={sessionId} {...history.notice}>
                {sessionCost && <SessionCostCard ref={costCardRef} t={t} cost={sessionCost} isFork={isFork}
                  onManageModels={onManageModels} onBudget={budget?.open} />}
                {messages.map((message) => (
                  <MessageItem
                    key={JSON.stringify([sessionId, message.id])}
                    t={t}
                    message={message}
                    assistantRef={linkedReply?.messageId === message.id ? selectedReply : undefined}
                    reviewNumber={message.role === "assistant" && !message.streaming ? ++completedTurns : undefined}
                    onReviewTurn={destination?.kind === "task" ? undefined : onReviewTurn}
                    onForkMessage={message.role === "user" ? onForkMessage : undefined}
                    forkRunning={streaming}
                    forkPending={forkPending}
                    canEdit={!streaming && message.id === latestUserId}
                    onEditSend={
                      message.role === "user" ? (text) => handleEditResend(message.id, text) : undefined
                    }
                    continuable={showContinue && message === last}
                    onContinue={() => handleSend(t("chat.continue.prompt"))}
                    code={codeAppearance}
                    stream={streamDisplay}
                    cost={costByMessage.get(message.id)?.cost}
                    unavailableReason={costByMessage.get(message.id)?.unavailableReason}
                    onEditCost={onEditCost}
                    onOpenSubagent={onOpenSubagent}
                    onOpenFile={onOpenFile}
                  />
                ))}
                {/* 流式等待行：转圈 + 轮换耐心等待提示，位于时间线最底部。 */}
                {streaming && <WaitingRow t={t} />}
              </HistoryRecoveryNotice>
            </div>
          </div>
        </div>
        {/* 底部 24px 渐隐只画在装饰覆盖层上；滚动容器与文字保持无遮罩渲染。 */}
        <div
          aria-hidden
          data-testid="chat-scroll-fade"
          className="pointer-events-none absolute inset-x-0 bottom-0 z-[1] h-(--space-6) bg-(--color-background) [-webkit-mask-image:linear-gradient(to_bottom,transparent,black)] [mask-image:linear-gradient(to_bottom,transparent,black)]"
        />
        {!historyRecovery && !pinned && (
          <button
            type="button"
            aria-label={t("chat.backToBottom")}
            title={t("chat.backToBottom")}
            onClick={() => {
              setPinned(true);
              scrollToBottom("smooth");
            }}
            // 会话列居中；浮动胶囊退场后不再为右侧槽位偏移。
            className="dropdown-in origin-bottom absolute bottom-4 left-1/2 z-[5] grid size-8 -translate-x-1/2 place-items-center rounded-full border border-(--color-border) bg-(--color-raised) text-(--color-muted) shadow-(--shadow-pop) hover:text-(--color-foreground)"
            data-state="open"
          >
            <ArrowDown size={14} strokeWidth={1.5} />
          </button>
        )}
      </div>

      {(hasPermission || question) && (
        <div
          data-testid="chat-approval-dock"
          className="scrollbar-thin min-h-0 shrink overflow-y-auto pb-2"
          style={{ paddingLeft: 24, paddingRight: 24 }}
        >
          <div className={columnClass}>
            {requests.map((request) => (
              <PermissionCard
                key={request.requestId}
                t={t}
                request={request}
                onRespond={onPermissionRespond}
                note={permissionNotes[request.requestId]}
                onNoteChange={(note) => onPermissionNote?.(request.requestId, note)}
                {...(onPermissionDenialOpen || Object.hasOwn(permissionDenialOpen, request.requestId)
                  ? { denialOpen: permissionDenialOpen[request.requestId] === true }
                  : {})}
                {...(onPermissionDenialOpen
                  ? { onDenialOpenChange: (open: boolean) => onPermissionDenialOpen(request.requestId, open) }
                  : {})}
              />
            ))}
            {question && (
              <QuestionCard key={question.requestId} t={t} request={question} onRespond={onQuestionRespond} />
            )}
          </div>
        </div>
      )}

      {forkInProgress && (
        <div className="mx-auto w-full max-w-(--layout-timeline-max) shrink-0 px-(--layout-chat-padding)">
          <ForkProgress t={t} />
        </div>
      )}
      <div className="shrink-0 pb-[clamp(10px,1.5vw,16px)]" style={{ paddingLeft: 24, paddingRight: 24 }}>
        <div className={columnClass}>
          <CapsuleRow
            t={t}
            input={activity}
            runsDetail={runsDetail}
            filesDetail={filesDetail}
            todosDetail={todosDetail}
            turnStartedAt={turnStartedAt}
            onOpenDockTab={onOpenDockTab}
            onCancelRun={onCancelRun}
          />
          {sessionId && <PendingRecovery
            key={`recovery:${sessionId}`} t={t} sessionId={sessionId} streaming={streaming} settings={settings}
            input={history.composer.inputRef} historyBlocked={history.composer.sendUnavailable?.title}
            onRecoveryApplied={onRecoveryApplied}
          />}
          {budget?.notice}
          <Composer
            key={sessionId}
            {...history.composer}
            sessionId={sessionId}
            composerDrafts={composerDrafts}
            t={t}
            mode="existing"
            streaming={streaming}
            settings={settings}
            onPatchSettings={onPatchSettings}
            onSend={handleSend}
            onStop={onStop}
            workspaceRoot={workspaceRoot}
            onManageModels={onManageModels}
            contextUsage={contextUsage}
            cost={historyRecovery ? undefined : sessionCost}
            budgetStatus={budget?.status}
            onShowCostSummary={() => costCardRef.current?.focus()}
            visionSupported={activeModelVision(settings)}
          />
        </div>
      </div>

      {budget?.dialog}
      {terminalPanel}
    </div>
  );
}
