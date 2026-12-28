import { useLayoutEffect, useRef, type ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import type { SettingsController } from "../../state/useSettings";
import type { SettingsSection } from "../SettingsView";

interface Props {
  section: SettingsSection;
  state: SettingsController["readState"];
  onRetry?: () => void;
  t: (key: string) => string;
  children: ReactNode;
}

/** 只有依赖完整设置的分区等待首读，其余独立页面仍可正常使用。 */
export function SettingsContent({ section, state, onRetry, t, children }: Props) {
  const body = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLSpanElement>(null);
  const retrySection = useRef<SettingsSection | null>(null);
  const waiting = state !== "ready" && (section === "models" || section === "appearance" || section === "general");
  const failed = state === "failed";
  useLayoutEffect(() => {
    if (retrySection.current !== section) retrySection.current = null;
    if (!retrySection.current || waiting) return;
    retrySection.current = null;
    if (document.activeElement !== document.body) return;
    const title = body.current?.querySelector("h1");
    if (title) {
      title.tabIndex = -1;
      title.focus({ preventScroll: true });
    }
  }, [section, waiting]);

  return (
    <div ref={body} className="scrollbar-thin h-full overflow-y-auto p-6 [&_h1[tabindex='-1']:focus-visible]:outline-none">
      {waiting ? (
        <div className={`mx-auto w-full ${section === "models" ? "max-w-[1000px]" : "max-w-[720px]"}`}>
          <h1 className={`text-[22px] font-bold text-(--color-foreground-strong) ${section === "models" ? "mb-5" : "mb-6"}`}>
            {t(`settings.section.${section}`)}
          </h1>
          <div className="flex min-h-16 flex-wrap items-center gap-3 rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised) p-4 max-[600px]:p-3">
            <span
              ref={status}
              tabIndex={-1}
              role={failed ? "alert" : "status"}
              onBlur={() => { retrySection.current = null; }}
              className={`flex min-w-0 flex-1 items-center gap-2 outline-none ${failed ? "text-(--color-foreground)" : "text-(--color-muted)"}`}
            >
              {failed && <CircleAlert size={16} strokeWidth={1.5} aria-hidden className="shrink-0 text-(--color-tool-err)" />}
              {t(`settings.read.${state}`)}
            </span>
            {failed && onRetry && (
              <button
                type="button"
                onClick={() => {
                  retrySection.current = section;
                  status.current?.focus({ preventScroll: true });
                  onRetry();
                }}
                className="h-8 shrink-0 rounded-(--radius-control-sm) border border-(--color-border) bg-(--color-surface) px-3 text-(--color-foreground) transition-colors duration-(--duration-quick) ease-(--ease-smooth-out) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) motion-reduce:transition-none"
              >
                {t("settings.read.retry")}
              </button>
            )}
          </div>
        </div>
      ) : children}
    </div>
  );
}
