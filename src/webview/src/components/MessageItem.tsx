// 消息行：用户 = 右对齐圆角气泡（悬停出复制；最近一条可编辑重发）；
// 助手 = 无头部帧（思考行/工具时间线/正文段），中断帧带「继续」图标钮。
import { useRef } from "react";
import { RotateCcw } from "lucide-react";
import type { ChatMessage, ModelInfo, TurnCostEstimate } from "../../../shared/ipc";
import { messageText } from "../../../shared/ipc";
import { MarkdownView, type CodeAppearance } from "./chat/MarkdownView";
import type { SearchHit } from "../../../shared/sessionSearchIpc";
import { CopyButton, UserBubble } from "./chat/UserBubble";
import { searchPosition } from "./chat/searchPosition";
import { SearchExcerpt } from "./chat/SearchExcerpt";
import { TurnSummary } from "./chat/TurnSummary";
import { TurnCostRow } from "./chat/TurnCostRow";
import { ThinkingRow } from "./chat/ThinkingRow";
import { ToolTimeline, type ToolRowTarget } from "./chat/ToolRow";
import { projectMessage } from "./chat/messageTimeline";
import { useTimelineAction } from "./chat/useTimelineOptions";
import type { ToolRowModel } from "./chat/toolRows";
import type { StreamDisplayOptions } from "./chat/toolGrouping";
import type { TaskRowClue } from "../state/subagentRuns";
import type { OpenTurnReview } from "../state/useTurnReview";

export { CopyButton };

interface Props {
  t: (key: string) => string;
  message: ChatMessage;
  searchHit?: SearchHit;
  /** 最近一条用户消息（且不在流式）= 可编辑重发。 */
  canEdit?: boolean;
  onEditSend?: (text: string) => void | Promise<void>;
  editModel?: ModelInfo;
  /** 宿主提供分叉能力时才显示入口；只回传切口消息 ID。 */
  onForkMessage?: (messageId: string) => void;
  forkPending?: boolean;
  forkRunning?: boolean;
  /** 中断的末条助手消息 = 显示「继续」图标钮。 */
  continuable?: boolean;
  onContinue?: () => void;
  /** 代码外观（外观设置）：高亮主题对 + 行号开关。 */
  code?: CodeAppearance;
  /** 消息流显示开关（设置解析结果）：思考关闭 = 每条助手消息只渲染首个
   *  思考块；todo 关闭 = 时间线隐藏 todo 工具行；分组 = 连续同类工具行聚合。
   *  缺省 = 旧行为（全显、不分组）。 */
  stream?: StreamDisplayOptions;
  toolTarget?: ToolRowTarget & { messageId: string };
  /** 子代理工具行：在右侧面板中查看该次运行（载荷含关联键/标题/结果文本，
   *  无法唯一确定时落归档列表）。 */
  onOpenSubagent?: (clue: TaskRowClue) => void;
  /** 文件工具行：文件簇点击在右侧 dock 打开文件标签。 */
  onOpenFile?: (row: ToolRowModel) => void;
  onReviewTurn?: OpenTurnReview;
  assistantRef?: React.Ref<HTMLDivElement>;
  reviewNumber?: number;
  /** 本轮费用估算；缺省不显示费用，且不由消息内容推断。 */
  cost?: TurnCostEstimate;
  /** 编辑本轮单价；只回传这一轮的原始估算。 */
  onEditCost?: (turn: TurnCostEstimate) => void;
  /** 宿主确认该已完成旧消息没有计量记录；不由 DTO 猜测。 */
  unavailableReason?: "usage" | "config";
}

export function MessageItem({ t, message, assistantRef, canEdit, onEditSend, editModel, onForkMessage, forkPending, forkRunning, continuable, onContinue, code, onOpenSubagent, onOpenFile, onReviewTurn, reviewNumber, stream, toolTarget, searchHit, cost, onEditCost, unavailableReason }: Props): React.JSX.Element {
  // 必须早于用户消息提前返回调用；前缀失效时整条重新投影，不借用旧配对。
  const previous = useRef<ReturnType<typeof projectMessage>["prefix"]>(undefined);
  const projection = projectMessage(message, stream, previous.current);
  previous.current = projection.prefix;
  const timeline = projection.timeline;
  const openFile = useTimelineAction(onOpenFile);
  const openSubagent = useTimelineAction(onOpenSubagent);
  if (message.role === "user") {
    return (
      <UserBubble
        t={t}
        message={message}
        searchHit={searchHit}
        canEdit={canEdit === true}
        editModel={editModel}
        onEditSend={onEditSend}
        onForkMessage={onForkMessage}
        forkPending={forkPending}
        forkRunning={forkRunning}
      />
    );
  }

  const streaming = message.streaming === true;
  const { segments } = timeline;
  const position = searchPosition(message, timeline, searchHit);
  const target = position.tool ?? (toolTarget?.messageId === message.id
    && timeline.rows.filter(row => row.rowKey === toolTarget.rowKey).length === 1 ? toolTarget : undefined);
  // 段间距 16px（参考行列表 gap-4）：思考行/工具时间线/正文段之间统一节奏。
  return (
    <div ref={assistantRef} tabIndex={assistantRef ? -1 : undefined}
      className="rise-in group/assistant-row flex flex-col gap-4 rounded-(--radius-control-sm) focus-visible:outline-2 focus-visible:outline-(--color-accent)">
      <TurnSummary key={message.id} message={message} timeline={timeline} target={target}
        textTarget={searchHit && position.segment !== undefined ? { key: searchHit.key, segment: position.segment } : undefined} enabled={stream?.aggregateResponse} continuable={continuable} t={t} code={code}
        onOpenFile={openFile} onReviewTurn={onReviewTurn} reviewNumber={reviewNumber}>
      {selection => segments.map((segment, index) => {
        const live = streaming && index === segments.length - 1;
        if (segment.kind === "thinking") {
          return (
            <ThinkingRow
              key={index}
              t={t}
              text={segment.text}
              live={live}
            />
          );
        }
        if (segment.kind === "tools") {
          const rows = segment.rows;
          return <ToolTimeline key={rows[0]!.rowKey} t={t} rows={rows} code={code}
            target={selection && rows.some(row => row.rowKey === selection.rowKey) ? selection : undefined}
            onOpenSubagent={openSubagent} onOpenFile={openFile} grouping={stream?.grouping} />;
        }
        const search = searchHit && position.segment === index
          ? { hit: searchHit, offset: position.offset!, excerpt: t("search.match.excerpt") } : undefined;
        return (
          <div key={index} className={search ? "min-h-6 border-l-2 border-(--color-accent) pl-3" : "min-h-6"}>
            <MarkdownView source={segment.text} animated={live} code={code} search={search} />
          </div>
        );
      })}
      </TurnSummary>
      {position.excerpt && <SearchExcerpt hit={position.excerpt} t={t} />}
      {cost?.messageId === message.id && <TurnCostRow t={t} cost={cost} onEditCost={onEditCost} unavailableReason={unavailableReason} />}
      {streaming && message.parts.length === 0 && (
        <div className="flex items-center gap-1.5 text-(--color-faint)">
          <LoaderCircleInline />
          {t("chat.thinking.live")}
        </div>
      )}
      {/* 中断帧的「继续」图标钮（参考规格：异常中断时挂在最近一条消息上）。 */}
      {continuable && (
        <div>
          <button
            type="button"
            onClick={onContinue}
            aria-label={t("chat.continue")}
            title={t("chat.continue")}
            className="grid size-7 place-items-center rounded-full border border-(--color-border) text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground)"
          >
            <RotateCcw size={13} strokeWidth={1.5} />
          </button>
        </div>
      )}
      {/* 悬停动作行（参考规格）：复制 + 时间戳，opacity-0 → hover 显现。 */}
      {!streaming && message.parts.length > 0 && (
        <div className="mt-1 flex items-center gap-1 opacity-0 transition-opacity group-hover/assistant-row:opacity-100 focus-within:opacity-100">
          <CopyButton t={t} text={messageText(message.parts)} />
          <time className="select-none text-[12px] text-(--color-faint)" dateTime={new Date(message.createdAt).toISOString()}>
            {new Date(message.createdAt).toTimeString().slice(0, 5)}
          </time>
        </div>
      )}
    </div>
  );
}

function LoaderCircleInline(): React.JSX.Element {
  return <span className="inline-block size-3 animate-spin rounded-full border border-(--color-border) border-t-(--color-foreground)" />;
}
