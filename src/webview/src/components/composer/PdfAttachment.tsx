import { useRef, useState } from "react";
import { FileText, X } from "lucide-react";
import type { AttachmentPart, AttachmentRepresentation } from "../../../../shared/ipc";
import { isScannedPdf, pageNames, scanPageNumbers, scanSize, type Translate } from "../../lib/scannedPdf";
import { contentUrl } from "./contentUrl";
import { ScannedPdfDialog } from "./ScannedPdfDialog";

interface Props {
  part: AttachmentPart;
  t: Translate;
  onApply?(pages: AttachmentRepresentation[]): void;
  onRemove?(): void;
  onMissing?(): void;
}

export function PdfAttachment({ part, t, onApply, onRemove, onMissing }: Props) {
  const [view, setView] = useState<AttachmentPart>();
  const trigger = useRef<HTMLButtonElement>(null);
  const [failed, setFailed] = useState<AttachmentPart>();
  const scan = isScannedPdf(part);
  const pages = scan ? scanPageNumbers(part) : [];
  const summary = !scan ? t("composer.attach.plainText") : !pages ? t("composer.attach.badPages") :
    pages.length ? pageNames(pages, t) : t("composer.attach.noText");
  const label = [part.name, scanSize(part), summary].join(" · ");
  const type = part.representations.length ? "composer.attach.change" : "composer.attach.select";
  const thumbnail = pages?.length && failed !== part ? part.representations.slice(0, onApply ? 1 : 3) : [];
  const detail = <>
    {thumbnail.length ? thumbnail.map(page => <img key={page.page} src={contentUrl(page.content.key)} alt=""
      onError={() => { setFailed(part); onMissing?.(); }} className="scan-mini" />) : <FileText size={16} aria-hidden />}
    <span className="scan-name">
      <span className="truncate">{part.name}</span>
      <small className="truncate">{onApply && scanSize(part) + " · "}{failed === part ? t("composer.attach.imageGone") : summary}</small>
    </span>
  </>;
  const show = () => setView(part);
  return <>
    {onApply ? <span className="scan-chip" title={label}>
      {detail}
      {scan && <button ref={trigger} type="button" className="scan-link" aria-haspopup="dialog"
        aria-description={label} onClick={show}>{t(type)}</button>}
      <button type="button" className="scan-remove" aria-label={t("composer.attach.remove")} aria-description={label}
        title={t("composer.attach.remove")} onClick={onRemove}><X size={14} aria-hidden /></button>
    </span> : <button className="scan-chip scan-sent" type="button" ref={trigger} onClick={show} disabled={!pages?.length}
      aria-label={t("composer.attach.reviewImages") + " · " + label} aria-haspopup="dialog" title={label}>{detail}</button>}
    {view === part && <ScannedPdfDialog part={part} t={t} trigger={trigger.current}
      onClose={() => setView(undefined)} onApply={onApply && (images => { setView(undefined); onApply(images); })} />}
  </>;
}
