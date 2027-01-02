import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { Plus, Square, ArrowUp, AtSign, Paperclip, Slash } from "lucide-react";
import type { AttachmentPart, ChatContextUsageSnapshot, HarnessSettings, PermissionMode, SessionCostEstimate } from "../../../shared/ipc";
import { ModelPicker } from "./composer/ModelPicker";
import { PermissionModePicker } from "./composer/PermissionModePicker";
import { AgentModePicker } from "./composer/AgentModePicker";
import type { HarnessSettingsPatch } from "../../../shared/settingsPatch";
import { ThinkingEffortPicker } from "./composer/ThinkingEffortPicker";
import { ContextMeter, contextPercent } from "./composer/ContextMeter";
import { ComputerButton } from "./composer/ComputerButton";
import { ComposerSuggest } from "./composer/ComposerSuggest";
import { AttachmentArea } from "./composer/AttachmentArea";
import { useAttachments } from "./composer/useAttachments";
import { activeInputModel } from "../lib/modelVision";
import { useComposerDraft } from "./composer/useComposerDraft";
import { useSuggestState } from "./composer/useSuggestState";
import { DropdownMenu, DropdownMenuItem } from "./ui/DropdownMenu";
import { useAgentModes } from "../state/useAgentModes";
import type { ComposerDrafts } from "../state/composerDrafts";
import { SessionCostStatus } from "./chat/SessionCostCard";

/** 外部注入的草稿（落地页快捷动作填入）：nonce 变化时整体替换并聚焦。 */
export interface ComposerDraft {
  text: string;
  nonce: number;
}

interface Props {
  t: (key: string) => string;
  mode: "landing" | "existing";
  streaming: boolean;
  settings: HarnessSettings | null;
  onPatchSettings: (patch: HarnessSettingsPatch) => void;
  onSend: (text: string, attachments: AttachmentPart[]) => void | Promise<void>;
  onStop: () => void;
  workspaceRoot?: string;
  header?: ReactNode;
  draft?: ComposerDraft;
  /** 主会话切换时由父级传入稳定的内存草稿仓库；落地页与辅助输入不传。 */
  sessionId?: string;
  composerDrafts?: ComposerDrafts;
  onManageModels?: () => void;
  /** undefined = 不渲染容量指示；null = 渲染 0% 灰环。 */
  contextUsage?: ChatContextUsageSnapshot | null;
  /** 仅主会话传入；窄窗在输入卡状态行显示费用摘要。 */
  cost?: SessionCostEstimate;
  onShowCostSummary?: () => void;
  budgetStatus?: React.ReactNode;
  visionSupported?: boolean;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  sendUnavailable?: { id?: string; title: string };
}

const TOOL_BUTTON = [
  "[&>button:not([data-toolbar-action])]:h-(--layout-control-height) [&>button:not([data-toolbar-action])]:gap-(--space-1)",
  "[&>button:not([data-toolbar-action])]:rounded-(--radius-control) [&>button:not([data-toolbar-action])]:border [&>button:not([data-toolbar-action])]:border-(--color-hairline)",
  "[&>button:not([data-toolbar-action])]:bg-(--color-surface) [&>button:not([data-toolbar-action])]:px-2 [&>button:not([data-toolbar-action])]:text-(length:--font-size-small)",
  "[&>button:not([data-toolbar-action])]:transition-colors [&>button:not([data-toolbar-action])]:duration-(--duration-quick) [&>button:not([data-toolbar-action])]:ease-(--ease-smooth-out)",
  "[&>button:not([data-toolbar-action]):hover]:border-(--color-border-hover) [&>button:not([data-toolbar-action]):hover]:bg-(--color-hover)",
  "[&>button:not([data-toolbar-action])]:focus-visible:outline-(length:--focus-ring-width) [&>button:not([data-toolbar-action])]:focus-visible:outline-offset-(--focus-ring-offset) [&>button:not([data-toolbar-action])]:focus-visible:outline-(--color-accent)",
  "[&>button:not([data-toolbar-action])>svg:first-child]:size-(--icon-size-sm) [&>button:not([data-toolbar-action])>svg:last-child:not(:first-child)]:size-(--icon-size-xs)",
].join(" ");
const CARD = [
  "relative flex flex-col overflow-hidden rounded-(--radius-card) border border-(--color-hairline) bg-(--color-raised) p-(--layout-composer-padding)",
  "shadow-(--shadow-card) transition-[border-color,box-shadow] duration-(--duration-quick) ease-(--ease-smooth-out)",
  "hover:border-(--color-border-hover) focus-within:border-(--color-accent) focus-within:shadow-[var(--shadow-card),var(--shadow-focus)] motion-reduce:transition-none",
].join(" ");

export function Composer({
  t, mode, streaming, settings, onPatchSettings, onSend, onStop, workspaceRoot = "",
  header, draft, sessionId, composerDrafts, onManageModels, contextUsage, cost, onShowCostSummary, budgetStatus, visionSupported, inputRef, sendUnavailable,
}: Props): React.JSX.Element {
  const localRef = useRef<HTMLTextAreaElement>(null);
  const ref = inputRef ?? localRef;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const agentModes = useAgentModes();
  const savedDraft = sessionId && composerDrafts ? composerDrafts.read(sessionId) : null;
  const draftState = useComposerDraft({ sessionId, composerDrafts, initialDraft: savedDraft });
  const attachmentState = useAttachments({
    t, visionSupported, model: activeInputModel(settings), text: draftState.value, textareaRef: ref,
    initialAttachments: savedDraft?.attachments,
    draftOwner: draftState.owner,
    onAttachmentsChange: draftState.setAttachments,
  });
  const {
    attachments, attachError, dragOver, setDragOver, blockedReason,
    importFiles, removeAttachment, clearAttachments, restoreAttachments,
  } = attachmentState;
  const sendBlocked = Boolean(sendUnavailable) || attachmentState.sendBlocked;
  const {
    value, caret, setValue, setCaret, currentEditVersion, restoreDraft, mountedRef,
  } = draftState;

  useEffect(() => {
    if (ref.current) autosize(ref.current);
  }, [value]);
  // 快捷动作草稿注入：nonce 变化时整体替换文本并聚焦。
  useEffect(() => {
    if (!draft) return;
    setValue(draft.text);
    setCaret(draft.text.length);
    requestAnimationFrame(() => ref.current?.focus());
  }, [draft]);

  const submit = (): void => {
    const text = value.trim();
    if (!text && attachments.length === 0) return;
    if (sendBlocked) return;
    const sendingAttachments = [...attachments];
    setValue("");
    setCaret(0);
    clearAttachments();
    const afterClear = currentEditVersion();
    const sending = { text, attachments: sendingAttachments };
    const owner = draftState.owner();
    const restoreFailed = owner?.beginSend();
    const textarea = ref.current;
    void Promise.resolve(onSend(text, attachments.map((draft) => draft.part)))
      .then(() => {
        if (mountedRef.current) requestAnimationFrame(() => {
          if (mountedRef.current) ref.current?.focus();
        });
      })
      .catch((cause: unknown) => {
        if (!mountedRef.current) {
          // 源会话已编辑过更新的本地草稿时，迟到的失败不得覆盖它。
          restoreFailed?.(sending);
          return;
        }
        if (restoreDraft(sending, afterClear)) {
          restoreAttachments(sending.attachments, cause);
          if (!sessionId) textarea?.focus();
        }
      });
  };

  const suggest = useSuggestState({ value, caret, setValue, setCaret, textareaRef: ref, workspaceRoot, onSubmit: submit });
  const canSend = value.trim().length > 0 || attachments.length > 0;
  const actionEnabled = streaming || (canSend && !sendBlocked);
  const actionButton = [
    "grid size-(--layout-send-size) shrink-0 place-items-center rounded-(--radius-pill) border",
    "transition-[background-color,color,transform] duration-(--duration-quick) ease-(--ease-smooth-out)",
    "focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-(--focus-ring-offset) focus-visible:outline-(--color-accent)",
    "active:scale-(--scale-tiny) motion-reduce:transform-none motion-reduce:transition-none",
    actionEnabled ? "border-transparent bg-(--color-brand) text-(--color-inverse) hover:bg-(--color-brand-hover)" : "border-(--color-hairline) bg-(--color-surface) text-(--color-faint)",
  ].join(" ");
  const cardHeight = mode === "landing"
    ? "min-h-(--layout-composer-min-height) [@media(max-height:760px)]:min-h-0"
    : "min-h-[calc(var(--layout-composer-min-height)_-_var(--space-6)_-_var(--border-width-hairline)_-_var(--border-width-hairline))] justify-between";

  return (
    <div className="relative w-full">
      {suggest.suggestOpen && (
        <ComposerSuggest
          t={t} kind={suggest.token!.kind} rows={suggest.rows} loading={suggest.loading}
          noWorkspace={suggest.noWorkspace} activeIndex={suggest.active} listboxId={suggest.listboxId}
          onHover={suggest.setActiveIndex} onAccept={suggest.accept}
        />
      )}
      <div
        data-testid="chat-composer"
        className={`${CARD} ${cardHeight} ${dragOver ? "border-(--color-accent)" : ""}`}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes("Files")) {
            event.preventDefault();
            setDragOver(true);
          }
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(event) => {
          if (!event.dataTransfer.files || event.dataTransfer.files.length === 0) return;
          event.preventDefault();
          setDragOver(false);
          void importFiles([...event.dataTransfer.files]);
        }}
      >
        {mode === "landing" && header && <div className="mb-1 min-w-0">{header}</div>}
        <AttachmentArea
          t={t} attachments={attachments} attachError={attachError} blockedReason={blockedReason}
          importing={attachmentState.importing} onRemove={removeAttachment}
          onPages={attachmentState.setPages} onMissing={attachmentState.markMissing}
        />
        <textarea
          ref={ref}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setCaret(event.target.selectionStart ?? event.target.value.length);
            autosize(event.target);
          }}
          onSelect={(event) => setCaret((event.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onKeyDown={suggest.onKeyDown}
          onPaste={(event) => {
            const files = event.clipboardData?.files;
            if (!files || files.length === 0) return;
            event.preventDefault();
            void importFiles([...files]);
          }}
          placeholder={t(mode === "landing" ? "chat.placeholder" : "chat.placeholder.followUp")}
          rows={1}
          aria-expanded={suggest.suggestOpen}
          aria-controls={suggest.suggestOpen ? suggest.listboxId : undefined}
          aria-activedescendant={suggest.suggestOpen && suggest.rows.length > 0 ? `${suggest.listboxId}-opt-${suggest.active}` : undefined}
          className="min-h-(--layout-input-min-height) max-h-(--layout-input-max-height) w-full resize-none overflow-y-auto bg-transparent p-0 text-(length:--font-size-body) leading-(--line-height-body) text-(--color-foreground-strong) outline-none placeholder:text-(--color-faint)"
        />
        <div className={`mt-2 flex flex-wrap items-center gap-2 text-(--color-muted) ${TOOL_BUTTON} [&>button:not([data-toolbar-action])]:text-(--color-foreground)`}>
          <DropdownMenu
            contentClassName="w-52"
            trigger={
              <button type="button" aria-label={t("composer.addContext")} title={t("composer.addContext")} className="grid size-(--layout-control-height) shrink-0 place-items-center">
                <Plus size={16} strokeWidth={1.5} />
              </button>
            }
          >
            <DropdownMenuItem onSelect={() => fileInputRef.current?.click()}>
              <span className="flex items-center gap-2"><Paperclip size={13} />{t("composer.attach")}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => suggest.insertPrefix("@")}>
              <span className="flex items-center gap-2"><AtSign size={13} />{t("chat.hint.at")}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => suggest.insertPrefix("/")}>
              <span className="flex items-center gap-2"><Slash size={13} />{t("chat.hint.slash")}</span>
            </DropdownMenuItem>
          </DropdownMenu>
          <ComputerButton t={t} settings={settings} onSelect={() => {
            const next = value.startsWith("/computer-control ") ? value : `/computer-control ${value}`;
            setValue(next);
            setCaret(next.length);
            suggest.closeSuggest();
            requestAnimationFrame(() => {
              ref.current?.focus();
              ref.current?.setSelectionRange(next.length, next.length);
            });
          }} />
          <input
            ref={fileInputRef} type="file" multiple className="hidden" data-testid="composer-file-input"
            onChange={(event) => {
              const files = event.target.files;
              if (files && files.length > 0) void importFiles([...files]);
              event.target.value = "";
            }}
          />
          <div className={`${TOOL_BUTTON} ${settings?.permissionMode === "full" ? "[&>button]:text-(--color-mode-accent)" : "[&>button]:text-(--color-foreground)"}`}>
            <PermissionModePicker t={t} value={settings?.permissionMode ?? "ask"} onChange={(mode: PermissionMode) => onPatchSettings({ permissionMode: mode })} />
          </div>
          <AgentModePicker t={t} modes={agentModes} value={settings?.activeAgentMode ?? "default"} onChange={(id) => onPatchSettings({ activeAgentMode: id })} />
          <div className="min-w-2 flex-1" />
          {settings ? (
            <ModelPicker
              t={t} settings={settings} activeProfileId={settings.activeProfileId} activeModel={settings.activeModel}
              onSelect={(profileId, modelId) => onPatchSettings({ activeProfileId: profileId, activeModel: modelId })}
              onManageModels={onManageModels}
            />
          ) : (
            <button type="button" disabled className="flex max-w-[200px] items-center gap-1 font-medium"><span className="truncate">{t("provider.mock")}</span></button>
          )}
          <ThinkingEffortPicker t={t} settings={settings} onPatchSettings={onPatchSettings} />
          <button
            type="button" data-toolbar-action onClick={streaming ? onStop : submit}
            disabled={!streaming && (!canSend || sendBlocked)}
            aria-label={streaming ? t("chat.stop") : t("chat.send")}
            aria-describedby={streaming ? undefined : sendUnavailable?.id}
            title={!streaming && sendBlocked ? sendUnavailable?.title ?? t(blockedReason ?? "composer.attach.importing") : streaming ? t("chat.stop") : t("chat.send")}
            className={actionButton}
          >
            {streaming ? <Square size={16} fill="currentColor" strokeWidth={0} className="icon-swap size-4" /> : <ArrowUp size={16} strokeWidth={2} className="icon-swap size-4" />}
          </button>
        </div>
      </div>
      {mode === "existing" && (
        <div data-testid="composer-status-row" className="mt-2 flex min-w-0 items-center gap-2 text-(length:--font-size-meta) leading-(--line-height-meta) text-(--color-faint)">
          <span className="min-w-0 flex-1 truncate font-mono" title={workspaceRoot || undefined}>{workspaceRoot || t("composer.keyboardHint")}</span>
          {cost && <SessionCostStatus t={t} cost={cost} onShowSummary={onShowCostSummary} />}
          {budgetStatus}
          {contextUsage !== undefined && (
            <span className="flex shrink-0 items-center gap-1">
              <ContextMeter t={t} snapshot={contextUsage} />
              <span className="font-mono tabular-nums">{contextPercent(contextUsage)}%</span>
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function readHeightToken(el: HTMLTextAreaElement, name: string, fallback: number): number {
  const value = Number.parseFloat(getComputedStyle(el).getPropertyValue(name).trim());
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function autosize(el: HTMLTextAreaElement): void {
  const min = readHeightToken(el, "--layout-input-min-height", 40);
  const max = readHeightToken(el, "--layout-input-max-height", 160);
  el.style.height = "auto";
  el.style.height = `${Math.min(Math.max(el.scrollHeight, min), max)}px`;
}
