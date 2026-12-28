import { useEffect, useId, useRef, useState } from "react";
import { Check, CircleAlert, CircleStop, Clock3, MessagesSquare, Play } from "lucide-react";
import type { AutomationDefinition } from "../../../shared/automationIpc";
import type { AutomationControls } from "../state/useAutomationRun";
import { Select } from "./ui/Select";

const icon = { size: 14, strokeWidth: 1.5, "aria-hidden": true, className: "shrink-0" } as const;
const small = "text-(length:--font-size-small) leading-(--line-height-small)";
const action = [
  "inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-(--radius-control-sm) border border-(--color-border) bg-(--color-surface) text-(--color-foreground)",
  "transition-colors duration-(--duration-quick) ease-(--ease-smooth-out) motion-reduce:transition-none enabled:hover:bg-(--color-hover) enabled:active:bg-(--color-selected)",
  "focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-(--focus-ring-offset) focus-visible:outline-(--color-accent) disabled:cursor-not-allowed disabled:opacity-(--state-disabled-opacity)",
].join(" ");
const message = `flex min-w-0 items-center gap-1 wrap-anywhere ${small} text-(--color-muted) [&[role=alert]]:text-(--color-foreground)`;

export function AutomationViewRun({ item, t, busy, controls, onSaved }: {
  item: AutomationDefinition;
  t: (key: string) => string;
  busy: boolean;
  controls: AutomationControls;
  onSaved: (saved: AutomationDefinition) => void;
}): React.JSX.Element {
  const [selected, setSelected] = useState<string | null>(null);
  const { sessions, runs, clear, start } = controls;
  const run = runs.get(item.id);
  const active = run?.status === "pending";
  const bound = item.targetSessionId !== undefined;
  const id = bound ? item.targetSessionId : active ? run.target.value : selected;
  const target = sessions.targets.find((chat) => chat.value === id);
  const failed = sessions.phase === "failed";
  const issue = sessions.phase === "loading" ? "loadingTargets"
    : failed ? "targetsFailed"
    : bound && !target ? "targetMissing"
    : !sessions.targets.length ? "noTargets" : null;
  const disabled = !item.enabled || active || busy;
  const hint = active ? "pending" : !item.enabled ? "enableFirst" : issue ?? (!target ? "chooseTarget" : "runHint");
  const infoId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLDivElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const restore = useRef<"retry" | "run" | null>(null);

  // 循环结束后的自动停用只应用于本次执行所见的版本，不能覆盖后来的人工开关。
  useEffect(() => {
    const disabledAt = run?.disabledAt;
    if (busy || !item.enabled || !run || disabledAt === undefined || !Number.isFinite(disabledAt)
      || disabledAt < run.submittedAt || item.updatedAt > run.submittedAt) return;
    onSaved({ ...item, enabled: false, updatedAt: disabledAt });
  }, [busy, item, onSaved, run]);

  // 会话被删除后又恢复，也需要重新明确选取。
  useEffect(() => {
    if (selected && !target) setSelected(null);
  }, [selected, target]);

  useEffect(() => {
    if (!restore.current || busy || active || sessions.phase === "loading") return;
    restore.current = null;
    if (document.activeElement !== document.body && document.activeElement !== button.current) return;
    const next = failed ? retry.current : bound ? button.current : picker.current?.querySelector("button");
    next?.focus();
  }, [active, busy, sessions.phase, failed, bound, run]);

  function execute() {
    if (disabled || issue || !target) return;
    restore.current = document.activeElement === button.current ? "run" : null;
    setSelected(null);
    void start(item, target);
  }

  return (
    <>
      {item.candidate.trigger.kind !== "manual" && (
        <p className={`mt-2 flex items-baseline gap-2 wrap-anywhere text-(--color-muted) max-[600px]:gap-1 ${small}`}>
          <strong className="shrink-0 font-medium text-(--color-foreground)">{t("automation.manualOnly")}</strong>
          <span aria-hidden className="shrink-0 text-(--color-faint)">·</span>
          <span>{t("automation.noInterval")}</span>
        </p>
      )}
      <div className="mt-3 flex min-w-0 items-center gap-3 max-[600px]:gap-2 max-[440px]:items-end">
        {issue ? (
          <div id={infoId} role={failed ? "alert" : "status"} className={`${message} flex-1 flex-wrap gap-x-2`}>
            {failed && <CircleAlert {...icon} className="shrink-0 text-(--color-tool-err)" />}
            <span>{t(`automation.${issue}`)}</span>
            {failed && (
              <button
                ref={retry}
                type="button"
                className={`${action} h-(--layout-control-height) px-2`}
                onClick={() => {
                  restore.current = document.activeElement === retry.current ? "retry" : null;
                  sessions.retry();
                }}
              >
                {t("automation.retry")}
              </button>
            )}
          </div>
        ) : (
          <div id={infoId} className="flex min-w-0 flex-1 flex-wrap items-center gap-2 max-[440px]:flex-col max-[440px]:items-start max-[440px]:gap-1 max-[440px]:[&>*]:w-full">
            <span className="flex shrink-0 items-center gap-1 text-(length:--font-size-small) text-(--color-muted)">
              <MessagesSquare {...icon} />
              {t(bound ? "automation.boundTarget" : "automation.onceTarget")}
            </span>
            {bound && target ? (
              <div className="flex min-w-0 flex-1 items-baseline gap-2" title={target.title}>
                <span className="truncate">{target.chatName}</span>
                <small className="truncate text-(length:--font-size-small) text-(--color-muted)">{target.project}</small>
              </div>
            ) : (
              <div ref={picker} className="min-w-0 flex-1 max-w-[calc(var(--layout-content-max)/2)] [&_button]:min-w-0">
                <Select
                  value={target?.value ?? t("automation.chooseTarget")}
                  ariaLabel={`${t("automation.onceTarget")} · ${item.name}`}
                  options={sessions.targets}
                  onChange={(value) => { setSelected(value); clear(item.id); }}
                  disabled={disabled}
                  fullWidth
                />
              </div>
            )}
          </div>
        )}
        <button
          ref={button}
          type="button"
          className={`${action} h-8 px-3 max-[600px]:px-2`}
          title={t(`automation.${hint}`)}
          aria-label={`${t("automation.runNow")} · ${item.name}`}
          aria-busy={active}
          aria-describedby={infoId}
          onClick={execute}
          disabled={disabled || !target || !!issue}
        >
          {active ? <Clock3 {...icon} /> : <Play {...icon} />}
          <span role={active ? "status" : undefined}>{t(active ? "automation.pending" : "automation.runNow")}</span>
        </button>
      </div>
      {!item.enabled && <div className="mt-1 wrap-anywhere text-(length:--font-size-meta) text-(--color-muted)">{t("automation.enableFirst")}</div>}
      {run && !active && (
        <div className={`mt-2 ${message}`} role={run.status === "failed" ? "alert" : "status"}>
          {run.status === "failed" ? <CircleAlert {...icon} className="shrink-0 text-(--color-tool-err)" />
            : run.status === "cancelled" ? <CircleStop {...icon} />
            : <Check {...icon} className="shrink-0 text-(--color-tool-ok)" />}
          <span title={bound ? undefined : run.target.title}>
            {t(`automation.${run.status}`)}{!bound && ` ${run.target.label}`}
          </span>
        </div>
      )}
    </>
  );
}
