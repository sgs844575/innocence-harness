import { CircleAlert, FileJson, Folder, RefreshCw, ShieldBan, ShieldCheck } from "lucide-react";
import type { PermissionRulePreview } from "../../../../shared/ipc";
import { DenialNote } from "./DenialNote";
import { LoadingSpinner, PermissionAction } from "./permissionControls";
import { ruleText, unavailableText, type Translate } from "./permissionPresentation";

export type RulePreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; data: Extract<PermissionRulePreview, { ok: true }> }
  | { status: "failed"; code: Extract<PermissionRulePreview, { ok: false }>["reasonCode"] };

export function RulePreview({ t, preview, saving, note, canChangeKind, onChooseKind, onNoteChange, onSave, onCancel, onReload }: {
  t: Translate;
  preview: RulePreviewState;
  saving: boolean;
  note: string;
  canChangeKind: boolean;
  onChooseKind: (kind: "allow" | "deny") => void;
  onNoteChange: (note: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onReload: () => void;
}): React.JSX.Element {
  if (preview.status === "idle") {
    return (
      <section className="mt-(--space-3)">
        <h3 className="m-0 text-(length:--font-size-body) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("permission.card.previewRule")}</h3>
        <p className="my-(--space-2) text-(length:--font-size-body) leading-(--line-height-body) text-(--color-foreground-strong)">{t("permission.card.chooseRuleKind")}</p>
        <div className="flex flex-wrap items-center gap-(--space-2)">
          <PermissionAction tone="secondary" onClick={() => onChooseKind("allow")}><ShieldCheck aria-hidden />{t("permission.card.ruleAllow")}</PermissionAction>
          <PermissionAction tone="danger" data-rule-direction onClick={() => onChooseKind("deny")}><ShieldBan aria-hidden />{t("permission.card.deny")}</PermissionAction>
          <PermissionAction tone="ghost" onClick={onCancel}>{t("permission.card.cancel")}</PermissionAction>
        </div>
      </section>
    );
  }

  if (preview.status === "loading") {
    return (
      <section className="mt-(--space-3)" aria-busy="true">
        <h3 className="m-0 text-(length:--font-size-body) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("permission.card.previewRule")}</h3>
        <div role="status" className="mt-(--space-2) flex items-center gap-(--space-2) text-(--color-muted)"><LoadingSpinner />{t("permission.card.loading")}</div>
        <div className="mt-(--space-4)"><PermissionAction tone="ghost" disabled={saving} onClick={onCancel}>{t("permission.card.cancel")}</PermissionAction></div>
      </section>
    );
  }

  if (preview.status === "failed") {
    return (
      <section className="mt-(--space-3)">
        <h3 className="m-0 text-(length:--font-size-body) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("permission.card.previewRule")}</h3>
        <div role="alert" className="mt-(--space-3) flex items-start gap-(--space-2) text-(length:--font-size-body) leading-(--line-height-body)">
          <CircleAlert aria-hidden className="mt-(--space-1) size-(--icon-size-sm) shrink-0 text-(--color-tool-err)" />
          <div className="min-w-0 flex-1 break-words text-(--color-foreground-strong)">{unavailableText(t, preview.code)}</div>
        </div>
        <div className="mt-(--space-4) flex flex-wrap items-center gap-(--space-2)">
          <PermissionAction tone="secondary" disabled={saving} onClick={onReload}><RefreshCw aria-hidden />{t("permission.card.retryPreview")}</PermissionAction>
          <PermissionAction tone="ghost" disabled={saving} onClick={onCancel}>{t("permission.card.cancel")}</PermissionAction>
        </div>
      </section>
    );
  }

  const { data } = preview;
  const allow = data.kind === "allow";
  return (
    <section className="mt-(--space-3)">
      <div className="flex flex-wrap items-center gap-(--space-2)">
        <h3 className="m-0 text-(length:--font-size-body) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("permission.card.previewRule")}</h3>
        <span className="min-w-0 flex-1" />
        <div role="group" aria-label={t("permission.card.ruleType")} className="inline-flex items-center rounded-(--radius-control) border border-(--color-border) bg-(--color-surface) p-0">
          <PermissionAction tone="ghost" data-rule-direction className={`min-h-6.5 rounded-(--radius-control-sm) px-(--space-3) ${allow ? "bg-(--color-selected) text-(--color-foreground-strong)" : ""}`} disabled={!canChangeKind || saving} onClick={() => onChooseKind("allow")}>{t("permission.card.ruleAllow")}</PermissionAction>
          <PermissionAction tone="ghost" data-rule-direction className={`min-h-6.5 rounded-(--radius-control-sm) px-(--space-3) ${!allow ? "bg-(--color-selected) text-(--color-foreground-strong)" : ""}`} disabled={!canChangeKind || saving} onClick={() => onChooseKind("deny")}>{t("permission.card.deny")}</PermissionAction>
        </div>
      </div>
      <dl className="mt-(--space-3) grid grid-cols-2 gap-(--space-2) gap-x-(--space-4) max-[600px]:grid-cols-1">
        <PreviewField label={t("permission.card.project")}><Folder aria-hidden />{data.project}</PreviewField>
        <PreviewField label={t("permission.card.configFile")}><FileJson aria-hidden /><code className="font-mono text-(length:--font-size-small)">{data.file}</code></PreviewField>
        <PreviewField label={t("permission.card.ruleType")}>{allow ? <ShieldCheck aria-hidden /> : <ShieldBan aria-hidden />}{t(allow ? "permission.card.ruleAllow" : "permission.card.deny")}</PreviewField>
        <PreviewField label={t("permission.card.scope")}>{t("permission.card.projectScope")}</PreviewField>
      </dl>
      <div className="mt-(--space-3) rounded-(--radius-control) border border-(--color-hairline) bg-(--color-surface) p-(--space-3)">
        <span className="text-(length:--font-size-small) font-(--font-weight-emphasis) tracking-(--tracking-ui) text-(--color-muted)">{t("permission.card.ruleTextLabel")}</span>
        <div className="mt-(--space-1) break-words text-(length:--font-size-body) font-(--font-weight-emphasis) leading-(--line-height-body) text-(--color-foreground-strong)">{ruleText(t, data)}</div>
        <div className="mt-(--space-1) break-words font-mono text-(length:--font-size-small) leading-(--line-height-body) text-(--color-muted)">{`permissions.${data.kind} · ${data.spec}`}</div>
      </div>
      <p className="mt-(--space-2) text-(length:--font-size-body) leading-(--line-height-body) text-(--color-muted)">{t("permission.card.ruleExactHint")}</p>
      {!allow ? (
        <DenialNote t={t} value={note} disabled={saving} onChange={onNoteChange} />
      ) : null}
      <div className="mt-(--space-4) flex flex-wrap items-center gap-(--space-2)">
        <PermissionAction tone={allow ? "primary" : "danger"} data-save-rule disabled={saving || !data.token} onClick={onSave}>
          {saving ? <LoadingSpinner /> : null}{saving ? t("permission.card.savingRule") : t(allow ? "permission.card.saveAllow" : "permission.card.saveDeny")}
        </PermissionAction>
        <PermissionAction tone="ghost" disabled={saving} onClick={onCancel}>{t("permission.card.cancel")}</PermissionAction>
      </div>
      {saving ? <p role="status" className="sr-only">{t("permission.card.savingRule")}</p> : null}
    </section>
  );
}

function PreviewField({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-(--space-1) gap-x-(--space-2) leading-(--line-height-body)">
      <dt className="text-(length:--font-size-small) text-(--color-muted)">{label}</dt>
      <dd className="inline-flex min-w-0 flex-wrap items-center gap-(--space-1) gap-x-(--space-2) break-words text-(length:--font-size-body) text-(--color-foreground-strong) [&>svg]:size-(--icon-size-xs) [&>svg]:shrink-0 [&>svg]:text-(--color-muted)">{children}</dd>
    </div>
  );
}
