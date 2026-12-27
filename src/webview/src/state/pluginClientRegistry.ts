import type { ComponentType, ReactNode } from "react";
import type { PluginInventory } from "../../../shared/ipc";

interface Slot {
  id: string;
  labelKey: string;
  icon?: ComponentType<{ size?: number; className?: string }>;
  render: () => ReactNode;
}

export interface PluginSlot extends Slot {
  /** 同名插槽按来源分开，切换插件时不复用旧组件。 */
  key: string;
}

interface ToolCard {
  title?: string;
  renderArgs?: boolean;
  renderResult?: boolean;
}

type Dispose = () => void;
type Registration = void | Dispose;

export interface PluginClientApi {
  registerPanel(slot: Slot): Dispose;
  registerSettingsSection(slot: Slot): Dispose;
  registerToolCard(name: string, card: ToolCard): Dispose;
  registerToolCardPrefix(prefix: string, card: ToolCard): Dispose;
}

export type PluginClientLoader = (url: string) => Promise<{
  default: (api: PluginClientApi) => Registration | Promise<Registration>;
}>;

export interface PluginClients {
  panels: readonly PluginSlot[];
  settings: readonly PluginSlot[];
  toolCardFor: (name: string) => ToolCard | undefined;
}

function release(dispose: Registration): void {
  if (typeof dispose !== "function") return;
  try {
    void Promise.resolve(dispose()).catch(() => undefined);
  } catch {
    // 单个模块的清理失败不能阻止其余模块卸载。
  }
}

/** 注册完成前不发布，注册失败时整组撤销。插件保留的回调在停用后失效。 */
function createClient(id: string, publish: () => void) {
  const panels = new Map<string, PluginSlot>();
  const settings = new Map<string, PluginSlot>();
  const cards = new Map<string, ToolCard>();
  const prefixes = new Map<string, ToolCard>();
  let disposed = false;
  let registered = false;
  let cleanup: Registration;

  function add<T>(map: Map<string, T>, key: string, value: T): Dispose {
    if (disposed) return () => {};
    if (typeof key !== "string" || !key.trim() || map.has(key)) throw new Error("Invalid or duplicate registration");
    map.set(key, value);
    if (registered) publish();
    return () => {
      if (!disposed && map.get(key) === value && map.delete(key) && registered) publish();
    };
  }

  function addSlot(map: Map<string, PluginSlot>, slot: Slot): Dispose {
    if (typeof slot.labelKey !== "string" || !slot.labelKey.trim() || typeof slot.render !== "function") {
      throw new Error("Invalid plugin slot");
    }
    return add(map, slot.id, { ...slot, key: `${id}:${slot.id}` });
  }

  function addCard(map: Map<string, ToolCard>, name: string, card: ToolCard): Dispose {
    const { title, renderArgs, renderResult } = card;
    if ((title !== undefined && typeof title !== "string") ||
        (renderArgs !== undefined && typeof renderArgs !== "boolean") ||
        (renderResult !== undefined && typeof renderResult !== "boolean")) {
      throw new Error("Invalid tool card");
    }
    return add(map, name, { title, renderArgs, renderResult });
  }

  const api: PluginClientApi = {
    registerPanel: (slot) => addSlot(panels, slot),
    registerSettingsSection: (slot) => addSlot(settings, slot),
    registerToolCard: (name, card) => addCard(cards, name, card),
    registerToolCardPrefix: (prefix, card) => addCard(prefixes, prefix, card),
  };

  return {
    panels, settings, cards, prefixes, api,
    get active() { return registered && !disposed; },
    activate(dispose: Registration) {
      if (disposed) return release(dispose);
      cleanup = dispose;
      registered = true;
      publish();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      release(cleanup);
      panels.clear();
      settings.clear();
      cards.clear();
      prefixes.clear();
    },
  };
}

function snapshot(clients: ReturnType<typeof createClient>[]): PluginClients {
  const active = clients.filter((client) => client.active);
  const cards = new Map(active.flatMap((client) => [...client.cards]));
  const prefixes = active.flatMap((client) => [...client.prefixes]).sort(([a], [b]) => b.length - a.length);
  return {
    panels: active.flatMap((client) => [...client.panels.values()]),
    settings: active.flatMap((client) => [...client.settings.values()]),
    toolCardFor: (name) => cards.get(name) ?? prefixes.find(([prefix]) => name.startsWith(prefix))?.[1],
  };
}

export const emptyPluginClients = snapshot([]);

/** 清单变更也包括热更新，模块地址按刷新批次区分。旧批次的异步结果不能覆盖新状态。 */
export function createPluginClientRegistry(loader: PluginClientLoader, publish: (state: PluginClients) => void) {
  let clients: ReturnType<typeof createClient>[] = [];
  let generation = 0;
  let disposed = false;

  function clear() {
    for (const client of clients) client.dispose();
    clients = [];
  }

  return {
    async refresh(inventory: () => Promise<PluginInventory>) {
      if (disposed) return;
      const request = ++generation;
      let rows: PluginInventory;
      try {
        rows = await inventory();
      } catch {
        rows = [];
      }
      if (request !== generation) return;
      clear();
      publish(emptyPluginClients);
      const ids = new Set(rows
        .filter(({ id, client, state }) => client && state === "active" && /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(id) && !id.endsWith("."))
        .map(({ id }) => id));
      await Promise.all([...ids].map(async (id) => {
        const client = createClient(id, () => publish(snapshot(clients)));
        clients.push(client);
        try {
          const module = await loader(`innocenceharness-plugin://${id}/dist/client.js?rev=${request}`);
          if (request !== generation) return;
          const cleanup = await module.default(client.api);
          if (request !== generation) client.dispose();
          client.activate(cleanup);
        } catch {
          client.dispose();
        }
      }));
    },
    dispose() {
      disposed = true;
      generation++;
      clear();
    },
  };
}
