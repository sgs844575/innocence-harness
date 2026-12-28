// 自定义下拉（替代原生 select）：内嵌底触发器 + popup 面板，当前项带对勾。
// 受控开合以便选中即关；面板走 dropdown-in 动效。
import { Fragment, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Popover } from "./Popover";
import { Check, ChevronDown } from "lucide-react";

export interface SelectOption {
  value: string;
  label: string;
  title?: string;
  icon?: ReactNode;
  group?: string;
}

export function Select({
  value,
  options,
  onChange,
  ariaLabel,
  fullWidth = false,
  icon,
  pill = false,
  popupLabel,
  iconOnly = false,
  disabled = false,
  onOpenChange,
  footer,
  widePopup = false,
  keyboardNavigation = false,
}: {
  value: string;
  options: readonly SelectOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  fullWidth?: boolean;
  icon?: ReactNode;
  pill?: boolean;
  popupLabel?: string;
  /** Compact selector used beside a separate primary action. */
  iconOnly?: boolean;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
  footer?: ReactNode | ((close: () => void) => ReactNode);
  widePopup?: boolean;
  /** 打开时聚焦当前选项，方向键移动，Tab 收起并回到触发器。 */
  keyboardNavigation?: boolean;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const current = options.find((option) => option.value === value);
  const initialFocus = useRef(false);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  function changeOpen(next: boolean) {
    initialFocus.current = keyboardNavigation && next;
    setOpen(next);
    onOpenChange?.(next);
  }
  function focusSelected() {
    // 等浮层接管焦点后再移动，避免被外层模态框拦截。
    if (!initialFocus.current) return;
    initialFocus.current = false;
    buttons.current[options.findIndex((option) => option.value === value)]?.focus();
  }
  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const count = options.length;
    let target: number;
    switch (event.key) {
      case "ArrowDown": target = (index + 1) % count; break;
      case "ArrowUp": target = (index + count - 1) % count; break;
      case "Home": target = 0; break;
      case "End": target = count - 1; break;
      case "Tab": event.preventDefault(); changeOpen(false); return;
      default: return;
    }
    event.preventDefault();
    buttons.current[target]?.focus();
  }
  return (
    <Popover
      open={open}
      onOpenChange={changeOpen}
      side="bottom"
      align={pill ? "start" : "end"}
      contentClassName={`scrollbar-thin max-h-[min(480px,var(--radix-popover-content-available-height))] overflow-y-auto ${widePopup ? "min-w-64" : "min-w-40"} max-w-[var(--radix-popover-content-available-width)] p-1 ${fullWidth ? "w-[var(--radix-popover-trigger-width)]" : ""}`}
      trigger={
        <button
          type="button"
          disabled={disabled}
          onKeyDown={keyboardNavigation ? (event) => {
            if (disabled || open || event.nativeEvent.isComposing ||
                (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
            event.preventDefault();
            changeOpen(true);
          } : undefined}
          aria-label={ariaLabel}
          title={current?.title ?? ariaLabel}
          className={iconOnly ? "grid h-7 w-5 shrink-0 place-items-center rounded-r-lg text-(--color-muted) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-45" : `flex h-8 min-w-0 items-center justify-between gap-2 border border-(--color-border) bg-(--color-surface) px-2.5 text-(--color-foreground) outline-none focus-visible:border-(--color-accent) ${pill ? "max-w-64 rounded-(--radius-pill)" : "min-w-36 rounded-md"} ${fullWidth ? "w-full" : ""}`}
        >
          {!iconOnly && icon && <span className="shrink-0 text-(--color-muted)" aria-hidden>{icon}</span>}
          {!iconOnly && <span className="truncate">{current?.label ?? value}</span>}
          <ChevronDown size={12} className="shrink-0 text-(--color-faint)" aria-hidden />
        </button>
      }
    >
      {popupLabel && <div className="px-2.5 py-1.5 text-(--color-faint)">{popupLabel}</div>}
      {options.map((option, index) => <Fragment key={option.value}>
        {option.group && option.group !== options[index - 1]?.group && <div className="mt-1 border-t border-(--color-border) px-2.5 pt-3 pb-1 text-(--color-faint)">{option.group}</div>}
        <button
          key={option.value}
          type="button"
          disabled={disabled}
          ref={keyboardNavigation ? (node) => { buttons.current[index] = node; } : undefined}
          onFocus={keyboardNavigation ? focusSelected : undefined}
          onKeyDown={keyboardNavigation ? (event) => navigate(event, index) : undefined}
          aria-pressed={option.value === value}
          title={option.title ?? option.value}
          onClick={() => {
            onChange(option.value);
            changeOpen(false);
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-(--color-foreground) outline-none hover:bg-(--color-hover) focus-visible:bg-(--color-hover)"
        >
          {(option.icon ?? icon) && <span className="shrink-0 text-(--color-muted)" aria-hidden>{option.icon ?? icon}</span>}
          <span className="min-w-0 flex-1 truncate">{option.label}</span>
          {option.value === value && <Check size={13} className="shrink-0 text-(--color-accent)" />}
        </button>
      </Fragment>)}
      {typeof footer === "function" ? footer(() => { setOpen(false); onOpenChange?.(false); }) : footer}
    </Popover>
  );
}
