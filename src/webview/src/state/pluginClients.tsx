import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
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
  // 替换桥或加载器时，上一轮清理可能还在运行。新注册表只等待相同 ID。
  const retiring = useRef(new Map<string, Promise<void>>());
  useEffect(() => {
    setClients(emptyPluginClients);
    if (!bridge) return;
    const registry = createPluginClientRegistry(loader, setClients, retiring.current);
    const refresh = (id?: string) => void registry.refresh(() => bridge.getPluginInventory(), id);
    const unsubscribe = bridge.onPluginsChanged(refresh);
    refresh();
    return () => {
      try {
        unsubscribe();
      } finally {
        void registry.dispose();
      }
    };
  }, [bridge, loader]);
  return <PluginContext.Provider value={clients}>{children}</PluginContext.Provider>;
}

export function usePluginClients() {
  return useContext(PluginContext);
}
