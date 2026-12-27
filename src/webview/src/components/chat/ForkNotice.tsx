import { FolderOpen, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";

type Translate = (key: string) => string;

export function EmptyChat({ t, noNewCalls }: { t: Translate; noNewCalls: boolean }): React.JSX.Element {
  return (
    <div className="flex min-h-full flex-col items-center justify-center gap-2 px-6 py-8 text-center text-(--color-foreground)">
      <span className="mb-2 grid size-10 place-items-center rounded-(--radius-pop) bg-(--color-surface) text-(--color-muted)">
        <FolderOpen aria-hidden size={20} strokeWidth={1.5} />
      </span>
      <p>{t("chat.fork.empty.chat")}</p>
      <p className="max-w-[48ch] text-(length:--font-size-small) leading-(--line-height-small) text-(--color-muted)">{t("chat.fork.empty.hint")}</p>
      {noNewCalls && <p className="text-(length:--font-size-small) text-(--color-muted)">{t("cost.noNewCalls")}</p>}
    </div>
  );
}

export function ForkProgress({ t }: { t: Translate }): React.JSX.Element {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 1000);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div
      role="status"
      aria-live="polite"
      className="mb-2 flex min-w-0 items-center gap-2 rounded-(--radius-control) border border-(--color-border) bg-(--color-raised) px-3 py-2 shadow-(--shadow-card)"
    >
      <LoaderCircle aria-hidden size={14} strokeWidth={1.5} className="shrink-0 animate-spin text-(--color-muted) motion-reduce:animate-none" />
      <div className="flex min-w-0 flex-col gap-1 leading-(--line-height-small)">
        <strong className="text-(length:--font-size-small) font-(--font-weight-emphasis)">{t("chat.fork.loading")}</strong>
        <span className="text-(length:--font-size-meta) text-(--color-muted)">{t(slow ? "chat.fork.loadingSlow" : "chat.fork.pendingDesc")}</span>
      </div>
    </div>
  );
}

export function ForkNotice({ t, notice }: {
  t: Translate;
  notice: { key: string; id: number } | null;
}): React.JSX.Element | null {
  if (!notice) return null;
  const failed = notice.key === "chat.fork.failed" || notice.key === "chat.fork.running";
  return (
    <div
      key={notice.id}
      role={failed ? "alert" : "status"}
      className="toast-in pointer-events-none fixed bottom-6 left-1/2 z-50 w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-full border border-(--color-border) bg-(--color-popup) px-4 py-2 text-center text-(--color-foreground) shadow-(--shadow-pop)"
    >
      {t(notice.key)}
    </div>
  );
}
