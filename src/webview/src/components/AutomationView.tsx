// 自动化页：加载已存任务，按行展示启停或删除的持久化结果。
import { useEffect, useId, useRef, useState } from "react";
import { ArrowLeft, CircleAlert, Trash2, Workflow } from "lucide-react";
import { canRunOnce, type AutomationDefinition } from "../../../shared/automationIpc";
import { api } from "../lib/ipc";
import { useAutomationRun, type AutomationControls } from "../state/useAutomationRun";
import { AutomationViewRun } from "./AutomationViewRun";
import { Switch } from "./ui/Switch";

type Translate = (key: string) => string;
type RowFeedback = "saving" | "deleting" | "toggleFailed" | "deleteFailed";

function AutomationAlert({ message }: { message: string }): React.JSX.Element {
  return (
    <div role="alert" className="mt-2 flex items-start gap-1 text-(length:--font-size-small) leading-(--line-height-small) text-(--color-foreground)">
      <CircleAlert size={15} strokeWidth={1.5} aria-hidden className="mt-0.5 shrink-0 text-(--color-tool-err)" />
      <span>{message}</span>
    </div>
  );
}

function AutomationRow({ item, t, onSaved, onDeleted, controls }: {
  item: AutomationDefinition;
  t: Translate;
  onSaved: (saved: AutomationDefinition) => void;
  onDeleted: (id: string) => void;
  controls: AutomationControls;
}): React.JSX.Element {
  const [feedback, setFeedback] = useState<RowFeedback | null>(null);
  const busy = feedback === "saving" || feedback === "deleting";
  const feedbackId = useId();
  const description = item.candidate.reviewSummary || item.candidate.trigger.expression;
  const focused = useRef<HTMLButtonElement | null>(null);

  // 若等待期间焦点已移到别处，不抢回焦点。
  useEffect(() => {
    if (busy) return;
    if (document.activeElement === document.body) focused.current?.focus();
    focused.current = null;
  }, [busy]);

  const mutate = async (action: "saving" | "deleting") => {
    if (busy) return;
    focused.current = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
    setFeedback(action);
    try {
      if (action === "deleting") {
        if (await api.deleteAutomation(item.id) === true) onDeleted(item.id);
        else setFeedback("deleteFailed");
        return;
      }
      const saved = await api.updateAutomation({ op: "setEnabled", id: item.id, enabled: !item.enabled });
      onSaved(saved);
      setFeedback(null);
    } catch {
      setFeedback(action === "deleting" ? "deleteFailed" : "toggleFailed");
    }
  };

  const summary = (
    <>
      <div className="min-w-0 flex-1">
        <div title={item.name} className="truncate font-medium text-(--color-foreground)">{item.name}</div>
        <p title={description} className="truncate text-(--color-faint)">{description}</p>
        {feedback && (
          <div id={feedbackId}>
            {busy
              ? <small role="status" className="text-(length:--font-size-meta) text-(--color-muted)">{t(`automation.${feedback}`)}</small>
              : <AutomationAlert message={t(`automation.${feedback}`)} />}
          </div>
        )}
      </div>
      <Switch
        checked={item.enabled}
        label={item.name}
        disabled={busy}
        busy={feedback === "saving"}
        describedBy={feedback ? feedbackId : undefined}
        onChange={() => void mutate("saving")}
      />
      <button
        type="button"
        aria-label={`${t("automation.delete")} ${item.name}`}
        title={`${t("automation.delete")} ${item.name}`}
        aria-describedby={feedback ? feedbackId : undefined}
        aria-busy={feedback === "deleting"}
        disabled={busy}
        onClick={() => void mutate("deleting")}
        className="grid size-7 shrink-0 place-items-center rounded-(--radius-control-sm) text-(--color-muted) enabled:hover:bg-(--color-hover) enabled:hover:text-(--color-tool-err) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-45"
      >
        <Trash2 size={14} strokeWidth={1.5} aria-hidden />
      </button>
    </>
  );
  const card = "rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised) px-4 py-3 max-[600px]:px-3 [&_[role=switch]>span]:bg-(--color-foreground-strong) [&_[role=switch]:enabled:hover]:shadow-(--shadow-focus)";
  const header = "flex items-center gap-3 max-[600px]:gap-2";
  if (!canRunOnce(item.candidate)) return <li className={`${card} ${header}`}>{summary}</li>;
  return (
    <li className={card}>
      <div className={header}>{summary}</div>
      <AutomationViewRun item={item} t={t} busy={busy} controls={controls} onSaved={onSaved} />
    </li>
  );
}

export function AutomationView({ t, onBack }: { t: Translate; onBack: () => void }): React.JSX.Element {
  const [items, setItems] = useState<AutomationDefinition[]>([]);
  const [load, setLoad] = useState<"loading" | "loaded" | "failed">("loading");
  const list = useRef<HTMLUListElement>(null);
  const focusFirst = useRef(false);
  const hasManual = items.some((item) => canRunOnce(item.candidate));
  const controls = useAutomationRun(hasManual, t("sidebar.noProject"));

  useEffect(() => {
    if (load !== "loading") return;
    let current = true;
    async function fetchItems() {
      try {
        const result = await api.listAutomations();
        if (!current) return;
        setItems(result);
        setLoad("loaded");
      } catch {
        if (current) setLoad("failed");
      }
    }
    void fetchItems();
    return () => { current = false; };
  }, [load]);

  useEffect(() => {
    if (focusFirst.current && document.activeElement === document.body) {
      list.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus();
    }
    focusFirst.current = false;
  }, [items]);

  const onSaved = (saved: AutomationDefinition) => {
    setItems((rows) => rows.map((row) => row.id === saved.id && row.updatedAt <= saved.updatedAt ? saved : row));
  };
  const onDeleted = (id: string) => {
    focusFirst.current = true;
    setItems((rows) => rows.filter((row) => row.id !== id));
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b border-(--color-hairline) px-5 py-3">
        <button
          type="button"
          onClick={onBack}
          aria-label={t("automation.back")}
          className="grid size-7 place-items-center rounded-(--radius-control-sm) text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) focus-visible:outline-2 focus-visible:outline-(--color-accent)"
        >
          <ArrowLeft size={15} strokeWidth={1.5} aria-hidden />
        </button>
        <h1 className="font-bold text-(--color-foreground-strong)">{t("automation.title")}</h1>
      </div>
      <div className="scrollbar-thin flex-1 overflow-y-auto px-5 py-6 max-[600px]:px-3 max-[600px]:py-4">
        <div className="mx-auto max-w-(--layout-content-max)">
          {load === "loading" && <p role="status" className="text-(--color-muted)">{t("automation.loading")}</p>}
          {load === "failed" && (
            <>
              <AutomationAlert message={t("automation.loadFailed")} />
              <button
                type="button"
                onClick={() => { focusFirst.current = true; setLoad("loading"); }}
                className="mt-3 h-8 rounded-(--radius-control-sm) border border-(--color-border) bg-(--color-surface) px-2.5 text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground-strong) focus-visible:outline-2 focus-visible:outline-(--color-accent)"
              >
                {t("automation.retry")}
              </button>
            </>
          )}
          {load === "loaded" && items.length === 0 && (
            <div className="flex flex-col items-center gap-2 pt-16 text-(--color-muted)">
              <Workflow size={20} strokeWidth={1.3} aria-hidden />
              {t("automation.empty")}
            </div>
          )}
          {hasManual && (
            <p className="mb-3 text-(length:--font-size-small) leading-(--line-height-small) text-(--color-muted)">{t("automation.runHint")}</p>
          )}
          {items.length > 0 && (
            <ul ref={list} className="space-y-2">
              {items.map((item) => (
                <AutomationRow key={item.id} item={item} t={t} onSaved={onSaved} onDeleted={onDeleted} controls={controls} />
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
