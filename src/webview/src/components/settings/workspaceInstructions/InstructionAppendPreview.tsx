import { memo } from "react";
import { ArrowRight, CircleCheck, Ellipsis, FileInput, FilePlus2, FileText, TriangleAlert } from "lucide-react";
import type { InstructionImportPreview, InstructionLine } from "../../../../../shared/workspaceInstructionsIpc";
import { PathLine } from "./InstructionScope";
import { bytes, number, units, type Label } from "./instructionText";

interface Props { proposal: InstructionImportPreview; label: Label }

export function risky(p: InstructionImportPreview) {
  return p.includedBytes < p.addedBytes || p.truncated > 0 || p.lost.length > 0;
}

export function caution(p: InstructionImportPreview, label: Label) {
  if (!p.includedBytes) return label("riskZero");
  if (p.includedBytes < p.addedBytes) return label("riskPartial", { keep: units(p.includedBytes, label) });
  if (!p.lost.length) return label("riskTruncated");
  if (p.lost.length > 1) return label("riskMultiple", { n: p.lost.length });
  const path = p.lost[0].split(/[\\/]/).slice(-2).join("/");
  return label("riskLost", { file: path.length > 60 ? "…" + path.slice(-59) : path });
}

function forecast(p: InstructionImportPreview, label: Label) {
  if (!p.includedBytes) return label("noneNew");
  if (p.includedBytes === p.addedBytes) return label("allNew");
  return label("someNew", { used: units(p.includedBytes, label), rest: units(p.addedBytes - p.includedBytes, label) });
}

function lines(values: InstructionLine[], added: boolean, label: Label) {
  return values.map(({ text, ending }, index) => <div key={index} className="wi-diffline"
    data-added={added} data-ending={ending}>
    <span aria-hidden>{added ? "+" : ""}</span>
    <code>{text}</code>
    <span className="wi-ending">{ending === "none" ? label("noEnding") : ending}</span>
  </div>);
}

/** 只以纯文本展现主机核实的差异。等待和错误状态变化不重建数千条增量行。 */
export const InstructionAppendPreview = memo(function InstructionAppendPreview({ proposal: p, label }: Props) {
  const append = p.operation === "append";
  const warn = risky(p);
  const Impact = warn ? TriangleAlert : CircleCheck;
  return <>
    <div className="wi-endpoints">
      <PathLine name={label("from")} icon={FileText} path={p.source} />
      <PathLine name={label("destination")} icon={append ? FileInput : FilePlus2}
        path={p.destination} tag={label(p.operation)} />
      {append && <p className="wi-hint wi-extra">{label("allSaved")}</p>}
    </div>
    <div className="wi-diffhead">
      <b>{label("additions")}</b>
      <span data-tone="good">
        {label(p.additions.length === 1 ? "oneAdded" : "added", { n: p.additions.length })} · {units(p.addedBytes, label)}
      </span>
    </div>
    <div className="wi-delta">
      {p.priorLines > 0 && <div className="wi-prior"><Ellipsis size={15} aria-hidden />{label("prior", { n: p.priorLines })}</div>}
      {lines(p.context, false, label)}
      {lines(p.additions, true, label)}
    </div>
    <p className="wi-hint wi-extra">{label("plainText")}</p>
    <div className="wi-forecast">
      <div className="wi-diffhead"><b>{label("forecast")}</b><span className="wi-digits">
        {number(p.before)} <ArrowRight size={14} aria-hidden /> {bytes(p.after, label)} / {units(p.limit, label)}
      </span></div>
      <div className="wi-impact" data-tone={warn ? "warn" : "muted"}>
        <Impact size={16} aria-hidden />
        <div>
          <p>{forecast(p, label)}</p>
          {p.truncated > 0 && <p>{label("cutTarget", { size: units(p.truncated, label) })}</p>}
          {p.lost.map(file => <p key={file}>{label("lost", { file })}</p>)}
        </div>
      </div>
      <p className="wi-hint wi-extra">{label("unchanged")}</p>
    </div>
  </>;
});
