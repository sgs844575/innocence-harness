import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { InnocenceCodeApi } from "../../../shared/ipc";
import { api, hasBridge } from "../lib/ipc";
import { createPluginClientRegistry, emptyPluginClients, type PluginClientLoader } from "./pluginClientRegistry";

export type { PluginClientApi, PluginClients, PluginClientLoader, PluginSlot } from "./pluginClientRegistry";

const PluginContext = createContext(emptyPluginClients);
const importClient: PluginClientLoader = (url) => import(/* @vite-ignore */ url);

interface Props {
  children: ReactNode;
  bridge?: Pick<InnocenceCodeApi, "getPluginInventory" | "onPluginsChanged">;
  loader?: PluginClientLoader;
}

export function PluginClientsProvider({ children, bridge = hasBridge() ? api : undefined, loader = importClient }: Props) {
  const [clients, setClients] = useState(emptyPluginClients);
  useEffect(() => {
    if (!bridge) return;
    const registry = createPluginClientRegistry(loader, setClients);
    const refresh = () => void registry.refresh(() => bridge.getPluginInventory());
    const unsubscribe = bridge.onPluginsChanged(refresh);
    refresh();
    return () => {
      unsubscribe();
      registry.dispose();
    };
  }, [bridge, loader]);
  return <PluginContext.Provider value={clients}>{children}</PluginContext.Provider>;
}

export function usePluginClients() {
  return useContext(PluginContext);
}
