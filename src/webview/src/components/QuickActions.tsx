import { Bug, Clock, FileText, Presentation } from "lucide-react";

interface QuickAction {
  id: string;
  labelKey: string;
  descriptionKey: string;
  promptKey: string;
  icon: typeof FileText;
}

const ACTIONS: readonly QuickAction[] = [
  { id: "weekly", labelKey: "chat.quick.weekly", descriptionKey: "landing.quick.weekly.desc", promptKey: "chat.quick.weekly.prompt", icon: FileText },
  { id: "bugfix", labelKey: "chat.quick.bugfix", descriptionKey: "landing.quick.bugfix.desc", promptKey: "chat.quick.bugfix.prompt", icon: Bug },
  { id: "slides", labelKey: "chat.quick.slides", descriptionKey: "landing.quick.slides.desc", promptKey: "chat.quick.slides.prompt", icon: Presentation },
  { id: "idle", labelKey: "chat.quick.idle", descriptionKey: "landing.quick.idle.desc", promptKey: "chat.quick.idle.prompt", icon: Clock },
];

/** 落地页建议卡片：点击把模板 prompt 填入输入卡（不直接发送）。 */
export function QuickActions({
  t,
  onPick,
}: {
  t: (key: string) => string;
  onPick: (prompt: string) => void;
}): React.JSX.Element {
  return (
    <div
      data-testid="landing-quick-actions"
      role="group"
      className="stagger-in mt-4 grid w-full grid-cols-4 gap-3 [@media(max-height:760px)]:mt-3 max-[1100px]:grid-cols-2"
      style={{ "--i": 2 } as React.CSSProperties}
    >
      {ACTIONS.map(({ id, labelKey, descriptionKey, promptKey, icon: Icon }) => (
        <button
          key={id}
          type="button"
          onClick={() => onPick(t(promptKey))}
          title={t(labelKey)}
          className="flex min-h-(--layout-card-min-height) min-w-0 flex-col items-start rounded-(--radius-card) border border-(--color-hairline) bg-(--color-raised) p-3 text-left text-(--color-foreground) transition-[background-color,border-color,transform] duration-(--duration-quick) ease-(--ease-smooth-out) hover:-translate-y-(--distance-hover) hover:border-(--color-border-hover) hover:bg-(--color-hover) active:scale-(--scale-tiny) motion-reduce:transform-none motion-reduce:transition-none [@media(max-height:760px)]:min-h-(--layout-card-min-height-compact)"
        >
          <span className="flex w-full items-center gap-2">
            <span className="grid size-8 shrink-0 place-items-center rounded-(--radius-pop) bg-(--color-surface) text-(--color-foreground)">
              <Icon size={16} strokeWidth={1.5} />
            </span>
            <span className="min-w-0 text-(length:--font-size-small) font-(--font-weight-emphasis)">{t(labelKey)}</span>
          </span>
          <span className="mt-2 block text-(length:--font-size-meta) leading-(--line-height-small) text-(--color-muted) text-balance">
            {t(descriptionKey)}
          </span>
        </button>
      ))}
    </div>
  );
}
