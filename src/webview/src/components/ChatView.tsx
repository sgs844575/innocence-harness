// 会话页：消息时间线 + 左缘虚线刻度 + 输入卡上方活动胶囊行 + 底部输入卡；
// 中断的末条助手消息带「继续」图标钮；上滚脱离贴底时出回到底部钮；发送即回贴底。
import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { ArrowDown } from "lucide-react";
import type { AttachmentPart, ChatMessage, ChatContextUsageSnapshot, ChatPermissionEvent, HarnessSettings, SessionCostEstimate, TurnCostEstimate } from "../../../shared/ipc";
import { AutomationRunHeader } from "./automation/navigation/AutomationRunHeader";
import type { AutomationOrigin } from "./automation/navigation/useAutomationNavigation";
import { TimelineMessages } from "./chat/TimelineMessages";
import { SearchMatchBar, useSearchLocation } from "./chat/SearchMatchBar";
import { FileWriteBack, FileWriteScope, useFileWriteTarget } from "../state/fileWrites";
import type { SearchMatchNavigation } from "../state/useSessionSearch";
import type { OpenTurnReview } from "../state/useTurnReview";
import { Composer } from "./Composer";
import { useRequestSurface, type RequestCardProps } from "./pendingRequests/cards/useRequestSurface";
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
import { useTimelineAction, useTimelineOptions } from "./chat/useTimelineOptions";
import { useTimelineScroll } from "./chat/useTimelineScroll";
import { activeInputModel, activeModelVision } from "../lib/modelVision";
import type { ToolRowModel } from "./chat/toolRows";
import type { TaskRowClue } from "../state/subagentRuns";

// 内容列宽度：默认 896px（max-w-4xl）；宽窗分档放宽，最大化时不显窄——
// 视口 ≥1280 放宽到 1024（5xl），≥1536 放宽到 1152（6xl）。三处共用保持一致。
const columnClass = "mx-auto w-full max-w-4xl xl:max-w-5xl 2xl:max-w-6xl";

interface Props extends RequestCardProps {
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
  settings: HarnessSettings | null;
  onPatchSettings: (patch: Partial<HarnessSettings>) => void;
  onSend: (text: string, attachments: AttachmentPart[]) => void | Promise<void>;
  /** 会话项目根（输入卡 @ 文件补全数据源）。 */
  workspaceRoot?: string;
  /** 编辑重发（替换语义）：截断 messageId 起的消息并以新文本重开一轮。 */
  onEditResend: (messageId: string, text: string) => void | Promise<void>;
  onStop: () => void;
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
  searchMatch?: SearchMatchNavigation;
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
  onReplayRequest,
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
  searchMatch,
  onRecoveryApplied,
  terminalPanel,
  contextUsage,
  cost,
  isFork = false,
  onEditCost,
}: Props): React.JSX.Element {
  const history = useHistoryControls(t, historyLoading, historyRecovery);
  // 贴底策略：用户上滚（scrollTop 减小）→ 暂停跟随；回到底部（距底 <48px）→ 恢复。
  const {
    scrollRef, returnRowRef, pinned, pinnedRef, scrollFraction, onScroll, onScrollIntent, onKeyDown, onTouchStart,
    onFocusCapture, seekTo, scrollToBottom, follow, locate,
  } = useTimelineScroll(sessionId);
  const requests = pendingPermissions ?? (permission ? [permission] : []);
  const hasPermission = requests.length > 0;

  const selectedReply = useRef<HTMLDivElement>(null);
  const positioned = useRef<object | undefined>(undefined);
  const destination = automationOrigin?.target;
  const search = searchMatch?.hit.sessionId === sessionId ? searchMatch : undefined;
  const hit = !historyLoading && !historyRecovery ? search?.hit : undefined;
  useSearchLocation(hit, scrollRef, locate);
  const writeTarget = useFileWriteTarget();
  useLayoutEffect(() => {
    if (!hit && writeTarget && !writeTarget.childId && writeTarget.sessionId === sessionId && !historyLoading) locate();
  }, [writeTarget, sessionId, historyLoading, hit, locate]);
  const linkedReply = !search && destination?.kind === "turn" && destination.sessionId === sessionId ? destination : undefined;
  const anchor = automationOrigin?.anchor ?? linkedReply;
  useLayoutEffect(() => {
    const reply = selectedReply.current;
    if (!linkedReply || !reply || positioned.current === anchor) return;
    positioned.current = anchor;
    // 定位一次即可。随后用户仍能自由滚动，发送新消息恢复跟随。
    reply.scrollIntoView?.({ behavior: "instant", block: "start", inline: "nearest" });
    locate();
    if (automationOrigin?.focus) reply.focus({ preventScroll: true });
  }, [linkedReply, anchor, automationOrigin?.focus, locate]);

  // 消息与显示状态推进时保持贴底；用户同帧表达的意图会先释放 pinnedRef。
  useLayoutEffect(() => {
    if (pinnedRef.current) scrollToBottom(streaming ? "auto" : "smooth");
  }, [messages, pinned, streaming, scrollToBottom, sessionId]);

  // 只有最后一条消息本身是中断回复才可续跑。分叉切口之前的历史没有完成元数据。
  const last = messages.at(-1);
  const showContinue = !streaming && !hasPermission && !question && last?.role === "assistant"
    && last.streaming !== true && last.completion == null;
  // 发送（含「继续」）一律回到贴底跟随；编辑重发同样回贴底。返回发送结果
  // （拒绝时输入卡据此恢复草稿）。
  const handleSend = useCallback((text: string, attachments: AttachmentPart[] = []): void | Promise<void> => {
    follow("auto");
    return onSend(text, attachments);
  }, [follow, onSend]);

  const handleEditResend = useCallback((messageId: string, text: string) => {
    follow("auto");
    return onEditResend(messageId, text);
  }, [follow, onEditResend]);

  const { code, base, pending } = useTimelineOptions(settings, sessionId, requests, question);
  const edit = useTimelineAction(handleEditResend);
  const resume = useTimelineAction(() => handleSend(t("chat.continue.prompt")));
  const fork = useTimelineAction(onForkMessage);
  const review = useTimelineAction(onReviewTurn);
  const changeCost = useTimelineAction(onEditCost);
  const agent = useTimelineAction(onOpenSubagent);
  const file = useTimelineAction(onOpenFile);
  const { byMessage: costByMessage, summary: sessionCost } = useMemo(
    () => projectChatCost(messages, cost, isFork),
    [messages, cost, isFork],
  );
  const costCardRef = useRef<HTMLElement>(null);
  const budget = useChatBudget(t, sessionId, sessionTitle, history.composer.inputRef, onManageModels);
  const waiting = useRequestSurface({
    t, surface: "chat", sessionId, historyLoading, onReplayRequest, pendingPermissions: requests, question,
    permissionNotes, permissionDenialOpen, onPermissionNote, onPermissionDenialOpen, onPermissionRespond, onQuestionRespond,
  });
  const showEmpty = Boolean(sessionId || isFork) && !historyLoading && !historyRecovery && !streaming && messages.length === 0 && !hasPermission && !question;

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      {search && <SearchMatchBar t={t} navigation={search} input={history.composer.inputRef} />}
      {!search && <FileWriteBack t={t} sessionId={sessionId} />}
      {waiting.header}
      {automationOrigin && <AutomationRunHeader t={t} origin={automationOrigin} />}
      <div className="relative min-h-0 flex-1">
        {!historyRecovery && messages.length > 0 && (
          <div className="absolute left-[12px] top-1/2 z-[5] -translate-y-1/2">
            <ChatDashes label={t("chat.jumpToPercent")} fraction={scrollFraction} onSeek={seekTo} />
          </div>
        )}
        <div
          ref={scrollRef}
          onScroll={onScroll}
          onWheel={onScrollIntent}
          onTouchStart={onTouchStart}
          onTouchMove={onScrollIntent}
          onKeyDown={onKeyDown}
          onFocusCapture={onFocusCapture}
          className={`scrollbar-thin h-full min-w-0 overflow-y-auto ${pinned ? "[overflow-anchor:none]" : ""}`}
          style={{ paddingLeft: 24, paddingRight: 24 }}
        >
          <div data-testid="chat-timeline" className={`${columnClass} ${showEmpty ? "h-full" : "pb-8"}`}>
            {showEmpty && <EmptyChat t={t} noNewCalls={isFork && cost?.totalTurns === 0} />}
            {/* 首内容顶部留白 24px；右上浮动胶囊已退场，不再为它预留避让空间。 */}
            <div className={showEmpty ? "hidden" : "space-y-5 pt-6"}>
              <HistoryRecoveryNotice key={sessionId} {...history.notice}>
                {sessionCost && <SessionCostCard ref={costCardRef} t={t} cost={sessionCost} isFork={isFork}
                  onManageModels={onManageModels} onBudget={budget?.open} />}
                <FileWriteScope sessionId={sessionId}>
                <TimelineMessages t={t} sessionId={sessionId} messages={messages} streaming={streaming} searchHit={hit}
                  code={code} base={base} pending={pending} byMessage={costByMessage}
                  linkedId={linkedReply?.messageId} assistantRef={selectedReply}
                  onReviewTurn={destination?.kind === "task" ? undefined : review}
                  onForkMessage={fork} forkPending={forkPending} onEditResend={edit} editModel={activeInputModel(settings)}
                  onContinue={showContinue ? resume : undefined} onEditCost={changeCost}
                  onOpenSubagent={agent} onOpenFile={file} />
                </FileWriteScope>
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
      </div>
      {!historyRecovery && !pinned && messages.length > 0 && (
        <div ref={returnRowRef} className="grid h-(--space-10) shrink-0 place-items-center">
          <button
            type="button"
            aria-label={t("chat.backToBottom")}
            title={t("chat.backToBottom")}
            onClick={() => follow("smooth")}
            className="dropdown-in origin-bottom grid size-(--space-8) place-items-center rounded-full border border-(--color-border) bg-(--color-raised) text-(--color-muted) shadow-(--shadow-pop) hover:text-(--color-foreground)"
            data-state="open"
          >
            <ArrowDown size={14} strokeWidth={1.5} />
          </button>
        </div>
      )}

      {waiting.cards}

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
