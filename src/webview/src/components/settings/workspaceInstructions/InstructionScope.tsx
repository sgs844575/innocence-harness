import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  Check, ChevronDown, ChevronUp, CircleCheck, CircleDashed, CircleHelp, CircleMinus, Folder,
  FolderGit2, FolderOpen, HardDrive, History, Lock, ShieldAlert, TriangleAlert, type LucideIcon,
} from "lucide-react";
import type { InstructionLayer } from "@innocenceharness/plugin-instructions/inspection";
import type { InstructionView } from "../../../../../shared/workspaceInstructionsIpc";
import { leaf, number, units, type Label } from "./instructionText";

type ReportView = Extract<InstructionView, { report: unknown }>;
interface ScopeProps {
  view: ReportView;
  label: Label;
  hintId: string;
  notice?: React.ReactNode;
}

export function PathLine({ name, icon: Icon, path, tag }: {
  name: string; icon: LucideIcon; path: string; tag?: string;
}) {
  return <div className="wi-where">
    <Icon size={15} aria-hidden /><span>{name}</span>
    <div className="wi-location"><code>{path}</code>{tag && <small>{tag}</small>}</div>
  </div>;
}

const outcomes = {
  included: [CircleCheck, "good", "predicted"], skipped: [CircleMinus, "warn", "skipDisk"],
  truncated: [TriangleAlert, "warn", "cutDisk"], empty: [CircleDashed, "muted", "empty"],
  blocked: [ShieldAlert, "error", "blocked"],
} as const;

interface RowProps {
  layer: InstructionLayer;
  remaining: number;
  start: boolean;
  end: boolean;
  index: number;
  preview: boolean;
  partial: boolean;
  label: Label;
}

function layerNote({ layer, remaining, end, partial, label }: RowProps) {
  if (layer.state === "skipped") {
    if (partial) return label("skipUnknown");
    return label(end ? "skipLast" : "skipReason", {
      remaining: units(remaining, label), size: units(layer.bytes, label),
    });
  }
  if (layer.state === "truncated") return label("cutReason", {
    used: units(layer.used, label), size: units(layer.bytes - layer.used, label),
  });
}

function LayerRow(props: RowProps) {
  const { layer, start, end, index, preview, label } = props;
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { directory, fileName, state, candidates } = layer;
  const [Icon, tone, predicted] = outcomes[state];
  const Chevron = open ? ChevronUp : ChevronDown;
  const where = start ? end ? "startEnd" : "start" : end ? "end" : undefined;
  const note = layerNote(props);
  const separator = directory.includes("\\") ? "\\" : "/";
  const title = fileName ? directory.replace(/[\\/]$/, "") + separator + fileName : directory;
  const folder = leaf(directory).replace(/[\\/]$/, "") + "/";
  useLayoutEffect(() => {
    const button = trigger.current;
    const scroll = button?.closest<HTMLElement>(".scrollbar-thin");
    if (!open || !button?.parentElement || !scroll) return;
    const frame = scroll.getBoundingClientRect();
    const bottom = button.parentElement.getBoundingClientRect().bottom;
    const top = button.getBoundingClientRect().top;
    scroll.scrollTop += Math.min(Math.max(0, bottom - frame.bottom + 15), Math.max(0, top - frame.top - 8));
  }, [open]);
  return <li>
    <button type="button" ref={trigger} className="wi-layer" data-instruction-layer={index + 1}
      data-result={state} aria-expanded={open} aria-controls={id} title={directory} onClick={() => setOpen(!open)}>
      <span className="wi-level" aria-hidden>{index + 1}</span>
      <span className="wi-fileinfo">
        <code title={title}>{folder}{fileName}</code>
        <span className="wi-meta">
          {where && <span>{label(where)}</span>}
          <span>{fileName ? units(layer.bytes, label) : label("noCandidate")}</span>
        </span>
      </span>
      <span className="wi-decision" data-tone={tone}><Icon size={15} aria-hidden />{label(preview ? predicted : state)}</span>
      <Chevron size={15} aria-hidden />
      {note && <span className="wi-why">{note}</span>}
    </button>
    <div id={id} hidden={!open}>
      {open && <div className="wi-details">
        <PathLine name={label("folder")} icon={Folder} path={directory} />
        {candidates.length > 0 ? <>
          <div className="wi-caption"><b>{label("candidates")}</b><small>{label("order")}</small></div>
          <ol className="wi-files" aria-label={label("candidates")}>
            {candidates.map(({ name, reason }) =>
              <li key={name}>
                <code>{name}</code>
                <span className="wi-reason" data-tone={reason === "selected" ? "good" :
                  ["unsafe", "denied", "notFile", "binary"].includes(reason) ? "warn" : "muted"}>
                  {reason === "selected" && <Check size={14} aria-hidden />}
                  {label(reason === "selected" ? "keep" : reason === "binary" ? "binaryFile" : reason)}
                </span>
              </li>)}
          </ol>
        </> : <p className="wi-hint wi-extra">{label("incompleteHistory")}</p>}
      </div>}
    </div>
  </li>;
}

export function InstructionScope({ view, label, hintId, notice }: ScopeProps) {
  const { root, boundary, layers, used, limit } = view.report;
  const partial = view.state === "partial";
  const preview = view.state === "preview";
  const Icon = preview ? HardDrive : History;
  const count = layers.filter(layer => layer.state === "included" || layer.state === "truncated").length;
  const summary = partial ? "partial" : count === 1 ? preview ? "estimateOne" : "single" : preview ? "estimateCount" : "count";
  const stop = partial ? "—" : layers.at(-1)?.directory ?? "—";
  const budget = label("budgetHint", { n: number(used), limit: number(limit) });
  let remaining = limit;

  return <>
    <div className="wi-lead"><Icon size={15} aria-hidden /><span>{label(preview ? "prediction" : "evidence")}</span></div>
    {notice}
    {preview && view.blocked && <div id={hintId} className="wi-notice" data-tone="warn" role="status">
      <Lock size={16} aria-hidden /><span>{label(view.blocked)}</span>
    </div>}
    {partial && <div className="wi-notice" data-tone="warn" role="status">
      <CircleHelp size={16} aria-hidden /><span>{label("partialInfo")}</span>
    </div>}
    <div className="wi-overview">
      <PathLine name={label("rootLabel")} icon={FolderOpen} path={root} tag={label(view.rootKind)} />
      <PathLine name={label("stopLabel")} icon={FolderGit2} path={stop} tag={label(boundary)} />
      {!partial && (boundary === "worktree" || boundary === "restricted") &&
        <p className="wi-hint">{label(boundary + "Hint")}</p>}
      {partial ? <small>{label("oldBudget")}</small> : <div className="wi-measure" title={budget}>
        <span>{label("allowance")}</span>
        <span className="wi-track" role="meter" aria-label={label("allowance")} aria-valuemin={0}
          aria-valuemax={limit} aria-valuenow={used} aria-valuetext={budget}>
          <i style={{ width: (used / limit * 100) + "%" }} />
        </span>
        <span className="wi-digits">{units(used, label)} <span data-tone="muted">/ {units(limit, label)}</span></span>
      </div>}
    </div>
    <div className="wi-head"><h2>{label("sources")}</h2><small>{label(summary, { n: count })}</small></div>
    <p className="wi-hint wi-priority">{label("priority")}</p>
    {!!layers.length && <ol className="wi-layers" aria-label={label("sources")}>
      {layers.map((layer, index) => {
        const allowance = remaining;
        remaining -= layer.used;
        return <LayerRow key={layer.directory} {...{ layer, index, preview, partial, label }}
          start={index === 0 && layer.directory === root} end={!partial && index === layers.length - 1}
          remaining={allowance} />;
      })}
    </ol>}
    {!partial && !count && <p className="wi-hint wi-extra">
      {label(layers.length === 1 && boundary === "solo" ? "noRulesHint" : "noRules")}
    </p>}
  </>;
}
