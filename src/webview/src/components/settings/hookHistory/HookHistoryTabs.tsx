import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { History, SlidersHorizontal } from "lucide-react";
import type { HookHistoryApi } from "../../../../../shared/hookHistoryIpc";
import { HookHistoryPanel } from "./HookHistoryPanel";
import { createHistoryState } from "./historyState";
import "./hookHistory.css";

interface Props {
  api?: HookHistoryApi;
  current: string | null;
  t: (key: string) => string;
  onSwitch: () => void;
  children: ReactNode;
}

export function HookHistoryTabs({ api, current, t, onSwitch, children }: Props) {
  const [active, setActive] = useState("config");
  const id = useId();
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const title = t("settings.section.hooks");
  const store = useMemo(() => api && typeof api.readHookHistory === "function" && typeof api.clearHookHistory === "function"
    && typeof api.onHookHistoryChanged === "function" ? createHistoryState(api, current) : null, [api, current]);
  if (!store) return <>
    <h1 className="mb-7 text-[28px] font-bold text-(--color-foreground-strong)">{title}</h1>
    {children}
  </>;
  const label = (key: string) => t("hook.history." + key);
  const tabs = [["config", SlidersHorizontal], ["history", History]] as const;
  function select(index: number) {
    const key = tabs[index][0];
    if (active !== key) { setActive(key); onSwitch(); }
    buttons.current[index]?.focus();
  }
  return <>
    <h1 className="hook-page-title">{title}</h1>
    <div className="hook-history-tabs" role="tablist" aria-label={title}>
      {tabs.map(([key, Icon], index) =>
        <button key={key} ref={node => { buttons.current[index] = node; }}
          role="tab" type="button" id={id + key} aria-controls={id} aria-selected={key === active}
          tabIndex={key === active ? 0 : -1} data-testid={"hook-" + key + "-tab"}
          onClick={() => select(index)} onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
            const { key } = event;
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
            event.preventDefault();
            select(key === "Home" ? 0 : key === "End" ? 1 : 1 - index);
          }}>
          <Icon size={15} aria-hidden />{label(key)}
        </button>)}
    </div>
    <section role="tabpanel" id={id} aria-labelledby={id + active}>
      {active === "history" ? <HookHistoryPanel store={store} current={current} label={label} /> : children}
    </section>
  </>;
}
