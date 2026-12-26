import type { ReactNode } from "react";
import { LoaderCircle } from "lucide-react";

export type ActionTone = "primary" | "secondary" | "danger" | "ghost";

const tones: Record<ActionTone, string> = {
  primary: "border-transparent bg-(--color-brand) text-(--color-inverse) hover:bg-(--color-brand-hover)",
  secondary: "border-(--color-border) bg-(--color-raised) text-(--color-foreground) hover:bg-(--color-hover)",
  danger: "border-(--color-border) bg-(--color-raised) text-(--color-tool-err) hover:bg-[color-mix(in_srgb,var(--color-tool-err)_10%,transparent)]",
  ghost: "border-transparent bg-transparent text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground)",
};

/** 所有交互控件共用 token 样式、键盘焦点与禁用态。 */
export function PermissionAction({
  children,
  tone = "secondary",
  disabled = false,
  onClick,
  label,
  className = "",
  "data-revoke-action": revokeAction,
  "data-single-deny": singleDeny,
  "data-rule-direction": ruleDirection,
  "data-save-rule": saveRule,
}: {
  children: ReactNode;
  tone?: ActionTone;
  disabled?: boolean;
  onClick: () => void;
  label?: string;
  className?: string;
  "data-revoke-action"?: boolean;
  "data-single-deny"?: boolean;
  "data-rule-direction"?: boolean;
  "data-save-rule"?: boolean;
}): React.JSX.Element {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={label}
      data-revoke-action={revokeAction ? "true" : undefined}
      data-single-deny={singleDeny ? "true" : undefined}
      data-rule-direction={ruleDirection ? "true" : undefined}
      data-save-rule={saveRule ? "true" : undefined}
      onClick={onClick}
      className={`inline-flex h-(--layout-control-height) shrink-0 items-center justify-center gap-(--space-1) rounded-(--radius-control) border px-(--space-3) text-(length:--font-size-small) font-(--font-weight-emphasis) whitespace-nowrap transition-colors duration-(--duration-quick) ease-(--ease-smooth-out) focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-(--focus-ring-offset) focus-visible:outline-(--color-accent) disabled:cursor-not-allowed disabled:opacity-(--state-disabled-opacity) motion-reduce:transition-none [&>svg]:size-(--icon-size-sm) [&>svg]:shrink-0 ${tones[tone]} ${className}`}
    >
      {children}
    </button>
  );
}

export function LoadingSpinner({ className = "" }: { className?: string }): React.JSX.Element {
  return <LoaderCircle aria-hidden className={`size-(--icon-size-md) motion-safe:animate-spin ${className}`} strokeWidth={1.5} />;
}
