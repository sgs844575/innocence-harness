import { useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { CircleAlert } from "lucide-react";
import type { HistoryRecovery } from "../../state/useChatHistory";

interface Props {
  t: (key: string) => string;
  recovery?: HistoryRecovery;
  statusId: string;
  input: RefObject<HTMLTextAreaElement | null>;
  children: ReactNode;
}

/** 主会话与辅助会话共享发送门控。首次读取期间保留空白时间线。 */
export function useHistoryControls(t: Props["t"], loading?: boolean, recovery?: HistoryRecovery) {
  const input = useRef<HTMLTextAreaElement>(null);
  const statusId = useId();
  const sendUnavailable = loading || recovery
    ? { id: recovery ? statusId : undefined, title: t(recovery && !recovery.pending ? "chat.history.failed" : "chat.history.retrying") }
    : undefined;
  return {
    composer: { inputRef: input, sendUnavailable },
    notice: { t, statusId, input, recovery },
  };
}

/** 重试期间保留可聚焦的状态行。用户已移动焦点时，不再代为回焦。 */
export function HistoryRecoveryNotice({ t, recovery, statusId, input, children }: Props) {
  const status = useRef<HTMLSpanElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useLayoutEffect(() => {
    if (!returnFocus.current || recovery?.pending) return;
    returnFocus.current = false;
    if (document.activeElement !== status.current && document.activeElement !== document.body) return;
    (recovery ? retry.current : input.current)?.focus({ preventScroll: true });
  }, [recovery, input]);

  if (!recovery) return children;
  return (
    <div className="flex min-h-16 flex-wrap items-center gap-3 rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised) p-4 max-[600px]:p-3">
      <span
        id={statusId}
        ref={status}
        tabIndex={-1}
        role={recovery.pending ? "status" : "alert"}
        onBlur={() => { returnFocus.current = false; }}
        className={`flex min-w-0 flex-1 items-center gap-2 wrap-anywhere outline-none ${recovery.pending ? "text-(--color-muted)" : "text-(--color-foreground)"}`}
      >
        {!recovery.pending && <CircleAlert size={16} strokeWidth={1.5} aria-hidden className="shrink-0 text-(--color-tool-err)" />}
        {t(recovery.pending ? "chat.history.retrying" : "chat.history.failed")}
      </span>
      {!recovery.pending && (
        <button
          type="button"
          ref={retry}
          onClick={() => {
            returnFocus.current = true;
            status.current?.focus({ preventScroll: true });
            recovery.retry();
          }}
          className="h-8 shrink-0 rounded-(--radius-control-sm) border border-(--color-border) bg-(--color-surface) px-3 text-(--color-foreground) transition-colors duration-(--duration-quick) ease-(--ease-smooth-out) hover:bg-(--color-hover) active:bg-(--color-selected) focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-(--focus-ring-offset) focus-visible:outline-(--color-accent) motion-reduce:transition-none"
        >
          {t("chat.history.retry")}
        </button>
      )}
    </div>
  );
}
