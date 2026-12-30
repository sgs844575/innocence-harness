import { useId, useLayoutEffect, useMemo, useRef } from "react";
import { Bot, Check, ChevronDown, ChevronUp, FileDiff, ListChecks } from "lucide-react";
import type { ReviewFileEntry } from "../../../../shared/ipc";
import { buildCapsules, type CapsuleInput, type CapsuleKind, type CapsuleSpec } from "../../state/capsuleRow";
import { OverflowFade } from "../OverflowFade";
import { ChangeCounts } from "../ChangeCounts";
import type { TodoItem } from "../chat/toolRows";
import { CapsulePops, type CapsuleRunsDetail } from "./CapsulePops";
import { ink } from "../dock/RunPresentation";
import { useCapsuleCollapse } from "./useCapsuleCollapse";
import { useCapsulePop } from "./useCapsulePop";

export type PrimaryDockTab = "review" | "todo" | "subagents" | "terminal";

export type { CapsuleRunRow, CapsuleRunsDetail } from "./CapsulePops";

export interface CapsuleRowProps {
  t: (key: string) => string;
  input: CapsuleInput;
  runsDetail: CapsuleRunsDetail;
  filesDetail?: readonly ReviewFileEntry[];
  todosDetail?: readonly TodoItem[];
  turnStartedAt: number;
  onOpenDockTab: (tab: PrimaryDockTab, opts?: { archive?: boolean; runId?: string }) => void;
  onCancelRun?: (childId: string) => void;
}

function primaryText(t: (key: string) => string, spec: CapsuleSpec, input: CapsuleInput): string {
  const label = t(spec.primary);
  return spec.kind === "git" ? label.replace("{n}", String(input.changes?.changedFiles ?? 0)) : label;
}

function ariaText(t: (key: string) => string, spec: CapsuleSpec, input: CapsuleInput): string {
  if (spec.kind === "todo") {
    return t(spec.ariaLabel)
      .replace("{done}", String(input.todos.done))
      .replace("{total}", String(input.todos.total));
  }
  if (spec.kind === "git") {
    const changes = input.changes!;
    const lines = t("changes.lines")
      .replace("{a}", String(changes.additions))
      .replace("{d}", String(changes.deletions));
    return `${primaryText(t, spec, input)} ${lines}`;
  }
  return t(spec.primary) + " " + t(spec.ariaLabel).replace("{count}", spec.secondary);
}

function CapsuleIcon({ spec, input }: { spec: CapsuleSpec; input: CapsuleInput }): React.JSX.Element {
  if (spec.kind === "activity") {
    return <Bot size={16} strokeWidth={1.5} aria-hidden className={ink} />;
  }
  if (spec.kind === "git") {
    return <FileDiff size={16} strokeWidth={1.5} aria-hidden />;
  }
  if (input.todos.done >= input.todos.total) {
    return (
      <span className="grid size-4 place-items-center rounded-full bg-(--color-tool-ok) text-(--color-raised)">
        <Check size={11} strokeWidth={1.5} aria-hidden />
      </span>
    );
  }
  return <ListChecks size={16} strokeWidth={1.5} aria-hidden />;
}

export function CapsuleRow({
  t,
  input,
  runsDetail,
  filesDetail,
  todosDetail,
  onOpenDockTab,
  onCancelRun,
}: CapsuleRowProps): React.JSX.Element | null {
  const idBase = useId();
  const pop = useCapsulePop();
  const owner = useRef(runsDetail.sessionId);
  const capsules = useMemo(() => buildCapsules(input), [input]);
  const kinds = useMemo(() => capsules.map((capsule) => capsule.kind), [capsules]);
  const collapse = useCapsuleCollapse(kinds);

  useLayoutEffect(() => {
    const switched = owner.current !== runsDetail.sessionId;
    owner.current = runsDetail.sessionId;
    if ((switched && pop.openKind === "activity") ||
      (pop.openKind !== null && !capsules.some(capsule => capsule.kind === pop.openKind))) pop.close();
  }, [capsules, pop.close, pop.openKind, runsDetail.sessionId]);

  if (capsules.length === 0) return null;
  const popId = (kind: CapsuleKind): string => `capsule-pop-${idBase}-${kind}`;
  const failed = input.runs.failed;

  return (
    <div className="@container w-full px-(--space-3)" data-testid="capsule-row-wrap">
      <div
        ref={collapse.rowRef}
        role="group"
        aria-label={t("capsule.row.label")}
        data-testid="capsule-row"
        data-wrap={collapse.wrap}
        className="flex min-w-0 flex-wrap items-center justify-center gap-x-(--space-2) gap-y-(--layout-list-gap) pb-(--space-4) @max-[640px]:gap-x-(--layout-row-gap-narrow)"
      >
        {capsules.map((spec) => {
          const hideLabel = spec.hideableLabel && collapse.hide[spec.kind];
          const open = pop.openKind === spec.kind;
          const Chevron = open ? ChevronDown : ChevronUp;
          const secondary = spec.kind === "git" ? (
            <ChangeCounts t={t} additions={input.changes!.additions} deletions={input.changes!.deletions} />
          ) : (
            spec.secondary
          );
          return (
            <button
              key={spec.kind}
              ref={(element) => {
                collapse.setCapsuleRef(spec.kind, element);
                pop.setTriggerRef(spec.kind, element);
              }}
              type="button"
              data-testid={spec.kind === "activity" ? "capsule-activity" : undefined}
              aria-haspopup="dialog"
              data-capsule={spec.kind}
              data-hide-label={hideLabel}
              data-state={open ? "open" : "closed"}
              aria-expanded={open}
              aria-controls={popId(spec.kind)}
              aria-label={ariaText(t, spec, input)}
              aria-description={spec.kind === "activity" && failed > 0 ? t("capsule.activity.failed").replace("{n}", String(failed)) : undefined}
              onClick={() => pop.toggle(spec.kind)}
              className={`group relative grid h-(--layout-activity-height) min-w-min max-w-(--layout-capsule-max-width) shrink-0 items-center gap-(--layout-capsule-gap) rounded-full border-[length:var(--layout-capsule-border-width)] border-(--color-capsule-border) bg-(--color-raised) pl-(--layout-capsule-padding-inline-start) pr-(--layout-capsule-padding-inline-end) text-(length:--font-size-body) leading-(--layout-capsule-line-height) font-(--font-weight-regular) whitespace-nowrap shadow-(--shadow-composer-soft) backdrop-blur-(--layout-capsule-blur) transition-colors duration-(--duration-quick) ease-(--ease-smooth-out) hover:border-(--color-capsule-border-hover) hover:bg-[color-mix(in_srgb,var(--color-raised)_50%,transparent)] data-[state=open]:border-(--color-capsule-border-hover) data-[state=open]:bg-[color-mix(in_srgb,var(--color-raised)_50%,transparent)] @max-[640px]:gap-(--layout-capsule-gap-narrow) ${
                hideLabel ? "grid-cols-[auto_auto]" : spec.kind === "activity" ? "grid-cols-[auto_minmax(0,1fr)]" : "grid-cols-[auto_minmax(0,1fr)_auto]"
              }`}
            >
              <span data-capsule-icon className="relative flex size-(--icon-size-sm) items-center justify-center">
                <CapsuleIcon spec={spec} input={input} />
              </span>
              {spec.kind === "activity" ? (
                <span className="flex min-w-0 items-center gap-1">
                  <span data-capsule-label className="flex min-w-0 flex-1 overflow-hidden">
                    <OverflowFade text={primaryText(t, spec, input)} fadeColor="var(--color-raised)" />
                  </span>
                  <span data-capsule-secondary className="inline-flex shrink-0 items-center gap-1 text-(length:--font-size-meta) leading-(--layout-capsule-secondary-line-height) text-(--color-text-secondary) tabular-nums">
                    <span className="h-3 border-l border-(--color-border)" aria-hidden />
                    {t(spec.ariaLabel).replace("{count}", spec.secondary)}
                    <Chevron size={14} strokeWidth={1.5} aria-hidden />
                  </span>
                </span>
              ) : (
                <>
                  <span
                    data-capsule-label
                    className={`flex min-w-0 flex-1 overflow-hidden ${hideLabel ? "invisible pointer-events-none absolute w-max" : ""}`}
                  >
                    <OverflowFade text={primaryText(t, spec, input)} fadeColor="var(--color-raised)" />
                  </span>
                  <span data-capsule-secondary className="shrink-0 text-(length:--font-size-meta) leading-(--layout-capsule-secondary-line-height) text-(--color-text-secondary) tabular-nums">
                    {secondary}
                  </span>
                </>
              )}
            </button>
          );
        })}
      </div>
      <CapsulePops
        t={t}
        runsDetail={runsDetail}
        filesDetail={filesDetail}
        todosDetail={todosDetail}
        openKind={pop.openKind}
        position={pop.position}
        onOpenDockTab={(...args) => {
          if (args[0] === "review") pop.closeToTrigger("git");
          if (args[0] === "subagents") pop.closeToTrigger("activity");
          onOpenDockTab(...args);
        }}
        onDismissActivity={() => pop.closeToTrigger("activity")}
        onCancelRun={onCancelRun}
        setPopRef={pop.setPopRef}
        popId={popId}
      />
    </div>
  );
}
