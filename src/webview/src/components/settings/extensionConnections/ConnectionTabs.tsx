import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Cable, SlidersHorizontal } from "lucide-react";
import type { ConnectionPanelProps } from "../../../../../shared/extensionConnectionsIpc";
import { createConnectionState, type ShowConfig } from "./connectionState";
import { ConnectionsPanel } from "./ConnectionsPanel";
import "./connections.css";

interface Props extends ConnectionPanelProps {
  t: (key: string) => string;
  editor: ReactNode;
  children: ReactNode;
  showConfig: ShowConfig;
  onTabChange: () => void;
}

export function ConnectionTabs({
  connectionsApi: api, connectionSessionId: current = null, connectionTarget: target,
  onConnectionRequest, t, editor, children, showConfig, onTabChange,
}: Props) {
  const id = useId();
  const [active, setActive] = useState(!!target);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const store = useMemo(() => api && typeof api.listConnections === "function" &&
    typeof api.retryConnection === "function" && typeof api.onConnectionsChanged === "function"
    ? createConnectionState(api, current, target) : null,
  [api, current, target?.sessionId, target?.createdAt, target?.connectionId]);
  useLayoutEffect(() => {
    if (target) setActive(true);
  }, [target?.sessionId, target?.createdAt, target?.connectionId]);
  const title = t("settings.section.mcp");
  const label = (key: string) => t("extension.connections." + key);

  if (editor) return <>{editor}</>;
  if (!store) return <div className="mx-auto w-full max-w-[832px]" data-testid="mcp-settings">
    <h1 className="mb-8 text-[32px] font-bold text-(--color-foreground-strong)">{title}</h1>
    {children}
  </div>;

  function select(index: number) {
    if (active !== !!index) { onTabChange(); setActive(!!index); }
    buttons.current[index]?.focus();
  }
  const configure: ShowConfig = (root, name) => {
    if (!showConfig(root, name)) return false;
    setActive(false);
    return true;
  };
  const tabs = [["config", SlidersHorizontal], ["connections", Cable]] as const;
  return <div className="mx-auto w-full max-w-[832px] connection-settings" data-testid="mcp-settings">
    <h1>{title}</h1>
    <div className="connections-tabs" role="tablist" aria-label={title}>
      {tabs.map(([key, Icon], index) =>
        <button type="button" role="tab" id={id + key} key={key} ref={node => { buttons.current[index] = node; }}
          data-testid={index ? "connections-tab" : "connections-config-tab"}
          aria-controls={id} aria-selected={active === !!index} tabIndex={active === !!index ? 0 : -1}
          onClick={() => select(index)} onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            select(event.key === "Home" ? 0 : event.key === "End" ? 1 : 1 - index);
          }}><Icon size={15} aria-hidden />{label(key)}</button>)}
    </div>
    <section role="tabpanel" id={id} aria-labelledby={id + (active ? "connections" : "config")}>
      {active
        ? <ConnectionsPanel current={current} store={store} label={label} showConfig={configure}
            onConnectionRequest={onConnectionRequest} />
        : children}
    </section>
  </div>;
}
