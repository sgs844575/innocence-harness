import { ArrowUpRight, Clock3, FileSearch, FileWarning, History, Info, RefreshCw, TriangleAlert } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ChatMessage } from "../../../../shared/ipc";
import type { TurnReviewCommandPort, TurnReviewQuery, TurnReviewView } from "../../../../shared/turnReviewIpc";
import { Select } from "../ui/Select";
import { TurnReviewFiles } from "./TurnReviewFiles";
import { TurnReviewSources } from "./TurnReviewSources";
import { TurnRestoreActions } from "./TurnRestoreActions";
import { TurnRestoreDialog } from "./TurnRestoreDialog";
import { useTurnRestore, type ReviewEscape } from "./useTurnRestore";
import { reviewTargetPath, reviewTurns, type Translate } from "./turnReviewModel";
import "./turnReview.css";
import "./turnRestore.css";

export interface TurnReviewPanelProps {
  t: Translate;
  sessionId: string;
  workspaceRoot?: string;
  messages: readonly ChatMessage[];
  historyRevision?: number;
  target?: { messageId: string; sequence: number; path?: string };
  load: (query: TurnReviewQuery) => Promise<TurnReviewView>;
  command?: TurnReviewCommandPort;
  onApplied?: () => void;
  children: ReactNode;
}

type Scope = "thread" | "workspace";
type Cursor = { request: string; scope: Scope; messageId?: string; path?: string };

export function TurnReviewPanel(props: TurnReviewPanelProps): React.JSX.Element {
  return <SessionReview key={props.sessionId} {...props} />;
}

function SessionReview({
  sessionId, workspaceRoot, messages, historyRevision, target, load, command, onApplied, t, children,
}: TurnReviewPanelProps) {
  const options = useMemo(() => sessionId ? reviewTurns(messages, t) : [], [sessionId, messages, t]);
  const chooser = useRef<HTMLDivElement>(null);
  const escape = useRef<(() => boolean) | null>(null);
  const id = useId();
  const request = JSON.stringify([target?.sequence, target?.messageId, target?.path]);
  const incoming: Scope = target?.messageId ? "thread" : "workspace";
  const [cursor, setCursor] = useState<Cursor>({ request, scope: incoming, messageId: target?.messageId, path: target?.path });
  // 相同入口仍可再次定位。切回工作区保留所选轮次，不把文件路径作为读取参数。
  if (target && cursor.request !== request) {
    setCursor({ request, scope: incoming, messageId: target.messageId || cursor.messageId, path: target.path });
  } else if (cursor.scope === "thread" && !cursor.messageId && options[0]) {
    // 在空会话中先打开了历史，首轮结束后也要锁定选择，不能随新回复切轮。
    setCursor({ ...cursor, messageId: options[0].value });
  }
  const { scope, messageId } = cursor;
  const selected = messageId ? options.find((option) => option.value === messageId) : options[0];
  const focusChooser = (source?: "preview") => {
    // 已从文件进入预览，同一入口后续重读只定位到轮次，避免旧路径再次抢焦点。
    if (source === "preview" && cursor.path) setCursor({ ...cursor, path: undefined });
    chooser.current?.querySelector("button")?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (!target) return;
    if (target.messageId && chooser.current) focusChooser();
    else document.getElementById(`${id}-${incoming}`)?.focus();
  }, [request, id]);

  function show(next: Scope) {
    setCursor({ request: cursor.request, scope: next, messageId: messageId || selected?.value });
    document.getElementById(`${id}-${next}`)?.focus();
  }
  function navigate(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    let next: Scope;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowRight": next = scope === "thread" ? "workspace" : "thread"; break;
      case "Home": next = "thread"; break;
      case "End": next = "workspace"; break;
      default: return;
    }
    event.preventDefault();
    show(next);
  }
  const workspaceLink = <button
    type="button" className="turn-review-button turn-review-soft" onClick={() => show("workspace")}
  >
    {t("turnReview.workspaceLink")}<ArrowUpRight size={14} strokeWidth={1.5} aria-hidden />
  </button>;

  return (
    <div className="turn-review flex min-h-0 min-w-0 flex-1 flex-col" onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing ||
          event.keyCode === 229 || !event.currentTarget.contains(event.target as Node)) return;
      if (!event.repeat && !escape.current?.()) return;
      event.preventDefault();
      event.stopPropagation();
    }}>
      <div role="tablist" aria-label={t("turnReview.scope")} className="turn-review-scope">
        {(["thread", "workspace"] as const).map((key) => (
          <button
            key={key} id={`${id}-${key}`} type="button" role="tab" className="turn-review-button"
            aria-controls={`${id}-panel`} aria-selected={key === scope} tabIndex={key === scope ? 0 : -1}
            onClick={() => show(key)} onKeyDown={navigate}
          >{t(`turnReview.${key}`)}</button>
        ))}
      </div>
      <div
        role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${scope}`}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        {scope === "workspace" ? children : <>
          {options.length > 0 && <div className="turn-review-chooser" ref={chooser}>
            <Select
              keyboardNavigation fullWidth icon={<History size={15} strokeWidth={1.5} aria-hidden />}
              ariaLabel={[t("turnReview.selectTurn"), selected?.label].filter(Boolean).join(" · ")}
              options={options} value={selected?.value ?? t("turnReview.selectTurn")} popupLabel={t("turnReview.selectTurn")}
              onChange={(value) => setCursor({ request: cursor.request, scope, messageId: value })}
            />
          </div>}
          {selected ? (
            <HistoryView
              key={JSON.stringify([cursor.request, selected.value, historyRevision, workspaceRoot, !!command])}
              t={t} sessionId={sessionId} messageId={selected.value} load={load} title={selected.label}
              command={command} onApplied={onApplied} escape={escape}
              focusPath={reviewTargetPath(cursor.path, workspaceRoot)}
              focusChooser={focusChooser} workspaceLink={workspaceLink}
            />
          ) : (
            <div className="turn-review-empty">
              <History size={22} strokeWidth={1.5} aria-hidden />
              <p role="status">{t(messageId ? "turnReview.removedTurn" : "turnReview.noTurns")}</p>
              {workspaceLink}
            </div>
          )}
        </>}
      </div>
    </div>
  );
}

function Notices({ t, view }: { t: Translate; view: TurnReviewView }) {
  const issues = [...new Set(view.issues)];
  if (!view.inherited && !issues.length) return null;
  const Icon = issues.length ? TriangleAlert : Info;
  return (
    <div role="note" className="turn-review-notice mb-1">
      <Icon size={15} strokeWidth={1.5} aria-hidden className={issues.length ? "text-(--color-tool-warn)" : ""} />
      <div className="grid min-w-0 gap-1">
        {view.inherited && <span>{t("turnReview.inherited")}</span>}
        {issues.map((issue) => <span key={issue}>{t(`turnReview.issue.${issue}`)}</span>)}
      </div>
    </div>
  );
}

function HistoryView({
  t, sessionId, messageId, title, focusPath, load, command, onApplied, escape, workspaceLink, focusChooser,
}: TurnReviewQuery & Pick<TurnReviewPanelProps, "load" | "command" | "onApplied"> & {
  t: Translate;
  title: string;
  focusPath?: string;
  escape: ReviewEscape;
  workspaceLink: ReactNode;
  focusChooser: (source?: "preview") => void;
}) {
  const [view, setView] = useState<TurnReviewView | null>();
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const loader = useRef(load);
  function reload(preserve = false) {
    // 决定生效后保留历史滚动位置和已展开文件。取得新引用之前，旧操作全部锁定。
    if (preserve) setRefreshing(true);
    else setView(undefined);
    setAttempt((value) => value + 1);
  }
  const restore = useTurnRestore({ sessionId, messageId, view, command, onApplied, refreshing, reload, escape, focusChooser });
  useLayoutEffect(() => { loader.current = load; }, [load]);
  useEffect(() => {
    let current = true;
    async function read() {
      try {
        const snapshot = await loader.current({ sessionId, messageId });
        if (current) setView(snapshot);
      } catch {
        if (current) setView(null);
      } finally {
        if (current) setRefreshing(false);
      }
    }
    void read();
    return () => { current = false; };
  }, [sessionId, messageId, attempt]);

  const missing = view?.state === "missing";
  const complete = view?.state === "recorded" && view.issues.length === 0;
  const Icon = missing ? History : FileSearch;
  const notices = view && <Notices t={t} view={view} />;
  return <>
    <div className="turn-review-caption turn-review-meta">
      <span className="min-w-0 flex-1">{t("turnReview.snapshot")}</span>
      {!restore.enabled && <span className="turn-review-tag">{t("turnReview.readOnly")}</span>}
      <TurnReviewSources t={t} title={title} files={view?.files ?? []} writable={restore.enabled} busy={restore.busy} />
    </div>
    {view?.files.length ? (
      <TurnReviewFiles t={t} files={view.files} focusPath={focusPath} notices={notices} restore={restore} />
    ) : (
      <div className="turn-review-scroll scrollbar-thin">
        {notices}
        {view === undefined ? (
          <div role="status" className="turn-review-empty">
            <Clock3 size={20} strokeWidth={1.5} aria-hidden />{t("turnReview.waiting")}
          </div>
        ) : view === null ? (
          <div className="turn-review-empty">
            <FileWarning size={24} strokeWidth={1.5} aria-hidden />
            <h3 role="alert">{t("turnReview.failed")}</h3>
            <button
              type="button" className="turn-review-button turn-review-soft"
              onClick={() => { focusChooser(); reload(); }}
            >
              <RefreshCw size={14} strokeWidth={1.5} aria-hidden />{t("chat.history.retry")}
            </button>
          </div>
        ) : (
          <div className="turn-review-empty">
            <Icon size={22} strokeWidth={1.5} aria-hidden />
            <h3 role="status">{t(missing ? "turnReview.missing" : complete ? "turnReview.noChanges" : "turnReview.incomplete")}</h3>
            {(missing || complete) && <p className="turn-review-note">{t(missing ? "turnReview.legacyNote" : "turnReview.emptyHint")}</p>}
            {workspaceLink}
          </div>
        )}
      </div>
    )}
    <TurnRestoreActions t={t} restore={restore} />
    {restore.dialog && <TurnRestoreDialog t={t} title={title} restore={restore} dialog={restore.dialog} />}
  </>;
}
