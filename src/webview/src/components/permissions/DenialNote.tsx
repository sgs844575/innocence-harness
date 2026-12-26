import { useId } from "react";
import type { Translate } from "./permissionPresentation";

/** 拒绝附注字段本身不提交；普通拒绝与规则保存由调用方放置各自唯一的确认按钮。 */
export function DenialNote({ t, value, disabled, onChange }: {
  t: Translate;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}): React.JSX.Element {
  const noteId = useId();
  return (
    <div className="mt-(--space-3)">
      <label htmlFor={noteId} className="block text-(length:--font-size-small) font-(--font-weight-emphasis) tracking-(--tracking-ui) text-(--color-muted)">{t("permission.card.reasonLabel")}</label>
      <textarea
        id={noteId}
        aria-label={t("permission.card.reasonLabel")}
        rows={2}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="mt-(--space-2) block max-h-40 min-h-16 w-full resize-y rounded-(--radius-control) border border-(--color-border) bg-(--color-background) p-(--space-2) text-(length:--font-size-body) leading-(--line-height-body) text-(--color-foreground-strong) focus:border-(--color-accent) focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-(--focus-ring-offset) focus-visible:outline-(--color-accent) disabled:opacity-(--state-disabled-opacity)"
      />
    </div>
  );
}
