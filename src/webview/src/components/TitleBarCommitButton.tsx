import { GitCommitHorizontal } from "lucide-react";
import { CommitPopover, type CommitPopoverProps } from "./CommitPopover";

type TitleBarCommitButtonProps = Pick<
  CommitPopoverProps,
  "t" | "root" | "branch" | "changes" | "onSwitched" | "onCommitted" | "onError" | "onOpenGraph" | "initialAction" | "openRequest" | "onOpenChange"
> & {
  /** 无仓库（root 仍存在）时禁用；无工作区始终禁用。 */
  disabled?: boolean;
};

/** 标题栏提交入口：只组合现有弹层，Git 数据与回调由 App 以节点注入。 */
export function TitleBarCommitButton({
  t,
  root,
  branch,
  changes,
  onSwitched,
  onCommitted,
  onError,
  onOpenGraph,
  initialAction,
  openRequest,
  onOpenChange,
  disabled = false,
}: TitleBarCommitButtonProps): React.JSX.Element {
  const noWorkspace = root.trim() === "";
  const unavailable = noWorkspace || disabled;
  const reason = noWorkspace ? t("titlebar.appMenu.noWorkspace") : t("dock.review.notRepo");
  const trigger = (
    <button
      type="button"
      disabled={unavailable}
      aria-label={t("commit.commit")}
      data-titlebar-commit=""
      aria-description={unavailable ? reason : undefined}
      title={unavailable ? reason : t("commit.commit")}
      className="app-no-drag mr-2 flex h-(--layout-control-height) shrink-0 items-center gap-1 rounded-(--radius-control) border border-(--color-hairline) bg-(--color-raised) px-2 text-(length:--font-size-small) font-(--font-weight-emphasis) whitespace-nowrap text-(--color-foreground) hover:border-(--color-border-hover) hover:bg-(--color-hover) disabled:cursor-not-allowed disabled:opacity-(--state-disabled-opacity) disabled:hover:border-(--color-hairline) disabled:hover:bg-(--color-raised)"
    >
      <GitCommitHorizontal size={16} strokeWidth={1.5} aria-hidden className="hidden" />
      <span>{t("commit.commit")}</span>
    </button>
  );
  if (unavailable) return trigger;
  return (
    <CommitPopover
      t={t}
      root={root}
      branch={branch}
      changes={changes}
      onSwitched={onSwitched}
      onCommitted={onCommitted}
      onError={onError}
      onOpenGraph={onOpenGraph}
      initialAction={initialAction}
      openRequest={openRequest}
      onOpenChange={onOpenChange}
      trigger={trigger}
    />
  );
}
