import { memo } from "react";
import type { ApprovalChange } from "../../../../shared/pendingApprovalIpc";
import type { Translate } from "./pendingRecoveryModel";

function lineText(text: string, t: Translate) {
  if (!text) return <span className="pending-meta select-none">{t("pendingRecovery.emptyLine")}</span>;
  // 单独的回车不是宿主的分行符。字节顺序标记、独立回车不得被渲染成看不见的改动。
  if (!/[\r\ufeff]/u.test(text)) return text;
  return text.split(/([\r\ufeff])/u).map((part, index) => {
    if (part !== "\r" && part !== "\ufeff") return part;
    const carriage = part === "\r";
    return <span key={index} className="pending-tag" title={t(carriage ? "pendingRecovery.returnMark" : "pendingRecovery.byteOrderMark")}>
      {carriage ? "CR" : "BOM"}
    </span>;
  });
}

function Side({ value, start, side, t }: { value: string; start: number; side: "old" | "new"; t: Translate }) {
  const rows = value.split("\n");
  const removed = side === "old";
  return rows.map((raw, index) => {
    const last = index === rows.length - 1;
    if (last && !raw) return null;
    const ending = last ? "none" : raw.endsWith("\r") ? "CRLF" : "LF";
    const text = ending === "CRLF" ? raw.slice(0, -1) : raw;
    const number = start + index;
    return (
      <div key={index} data-testid="pending-recovery-line" data-side={side} data-line={number} data-ending={ending}
        className={"pending-line " + (removed ? "diff-line-del" : "diff-line-add")}>
        <span className="pending-meta select-none" aria-label={t(removed ? "pendingRecovery.oldLine" : "pendingRecovery.newLine")
          .replace("{n}", String(number))}>{number}</span>
        <span className="select-none" aria-hidden>{removed ? "−" : "+"}</span>
        <span className="select-text">{lineText(text, t)}</span>
        <span className="pending-meta select-none">{last ? t("pendingRecovery.noNewline") : ending}</span>
      </div>
    );
  });
}

const ChangeRows = memo(function ChangeRows({ changes, t }: { changes: ApprovalChange[]; t: Translate }) {
  return <div className="w-max min-w-full">
    {changes.map(({ before, after, oldStart, newStart }, index) => (
      <div key={index} className="pending-hunk" data-testid="pending-recovery-hunk" role="group"
        aria-label={t("pendingRecovery.hunk").replace("{n}", String(index + 1))}>
        <Side value={before} start={oldStart} side="old" t={t} />
        <Side value={after} start={newStart} side="new" t={t} />
      </div>
    ))}
  </div>;
});

export function PendingApprovalDiff({ changes, t, locked }: { changes: ApprovalChange[]; t: Translate; locked: boolean }) {
  return (
    <div className="pending-diff scrollbar-thin" dir="ltr" role="region" tabIndex={locked ? -1 : 0}
      aria-label={t("pendingRecovery.impact")} data-testid="pending-recovery-diff">
      <ChangeRows changes={changes} t={t} />
    </div>
  );
}
