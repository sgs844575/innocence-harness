import { Search, Store } from "lucide-react";

// 技能与插件页共用无搜索态，避免图标、层级和清空动作再次漂移。
export function NoMatchesCard({ label, onClear, children }: {
  label: (key: string) => string; onClear(): void; children?: React.ReactNode;
}): React.JSX.Element {
  return <div role="status" className="flex min-h-[180px] flex-col items-center justify-center gap-3 rounded-(--radius-pop) border border-(--color-border) bg-(--color-panel) p-5 text-center text-(--color-muted)">
    <Search size={24} strokeWidth={1.3} aria-hidden />
    <strong className="text-(--color-foreground)">{label("noResults")}</strong>
    <span>{label("searchHint")}</span>
    <button type="button" onClick={onClear} className="rounded-md border border-(--color-border) px-3 py-1.5 text-[13px] text-(--color-foreground) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent)">{label("clearSearch")}</button>
    {children}
  </div>;
}

export function PluginsEmptyCard({ title, children }: {
  title: string; children?: React.ReactNode;
}): React.JSX.Element {
  return <div role="status" className="flex min-h-[180px] flex-col items-center justify-center gap-3 rounded-(--radius-pop) border border-(--color-border) bg-(--color-panel) p-5 text-center text-(--color-muted)">
    <Store size={24} strokeWidth={1.3} className="text-(--color-faint)" aria-hidden />
    <strong className="text-(--color-foreground)">{title}</strong>
    {children}
  </div>;
}
