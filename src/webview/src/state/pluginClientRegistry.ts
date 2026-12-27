import type { ComponentType, ReactNode } from "react";
import type { PluginInventory } from "../../../shared/ipc";
import { isPluginClientId } from "../../../shared/pluginClientId";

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
type Registration = void | (() => void | Promise<void>);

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

async function release(dispose: Registration): Promise<void> {
  if (typeof dispose !== "function") return;
  try {
    await dispose();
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
  let registering: Promise<void> | undefined;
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
    register(module: Awaited<ReturnType<PluginClientLoader>>) {
      // 先登记在途任务再执行外部代码。注册期间被停用时，迟到的清理也要等完。
      registering = Promise.resolve().then(async () => {
        if (disposed) return;
        const dispose = await module.default(api);
        if (disposed) return release(dispose);
        cleanup = dispose;
        registered = true;
        publish();
      });
      return registering;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      panels.clear();
      settings.clear();
      cards.clear();
      prefixes.clear();
      return registered ? release(cleanup) : registering?.catch(() => undefined);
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

type Client = ReturnType<typeof createClient>;

// 同一渲染进程重建注册表后也不要命中上一批次的模块缓存。
let revision = 0;

export function createPluginClientRegistry(
  loader: PluginClientLoader,
  publish: (state: PluginClients) => void,
  retiring = new Map<string, Promise<void>>(),
) {
  let clients = new Map<string, Client>();
  const invalidated = new Set<string>();
  let generation = 0;
  let disposed = false;

  function notify() {
    if (!disposed) publish(snapshot([...clients.values()]));
  }

  function retire(id: string, client: Client) {
    const done = client.dispose();
    if (!done) return;
    retiring.set(id, done);
    void done.then(() => {
      if (retiring.get(id) === done) retiring.delete(id);
    });
    return done;
  }

  async function start(id: string, client: Client) {
    const previous = retiring.get(id);
    if (previous) await previous;
    if (clients.get(id) !== client) return;
    try {
      const module = await loader(`innocenceharness-plugin://${id}/dist/client.js?rev=${++revision}`);
      if (clients.get(id) === client) await client.register(module);
    } catch {
      // 坏模块隔离，下一次清单刷新可以重试。迟到的异常不影响后继实例。
      if (clients.get(id) === client) {
        clients.delete(id);
        await retire(id, client);
      }
    }
  }

  return {
    async refresh(inventory: () => Promise<PluginInventory>, changedId?: string) {
      if (disposed) return;
      // 清单只采信最新响应，但未处理的热更新要跨请求、跨读取失败合并。
      if (isPluginClientId(changedId) && clients.has(changedId)) invalidated.add(changedId);
      const request = ++generation;
      let rows: PluginInventory;
      try {
        rows = await inventory();
      } catch {
        return;
      }
      if (disposed || request !== generation || !Array.isArray(rows)) return;
      const previous = clients;
      const next = new Map<string, Client>();
      for (const row of rows) {
        if (row?.client !== true || row.state !== "active" || !isPluginClientId(row.id) || next.has(row.id)) continue;
        const retained = invalidated.has(row.id) ? undefined : previous.get(row.id);
        next.set(row.id, retained ?? createClient(row.id, notify));
      }
      invalidated.clear();
      clients = next;

      const removed = [...previous].filter(([id, client]) => next.get(id) !== client);
      const stopping = removed.map(([id, client]) => retire(id, client));
      const retainedOrder = [...next.keys()].filter((id) => previous.has(id));
      if (removed.length || [...previous.keys()].some((id, index) => id !== retainedOrder[index])) {
        notify();
      }
      const starting = [...next].filter(([id, client]) => previous.get(id) !== client)
        .map(([id, client]) => start(id, client));
      await Promise.all([...stopping, ...starting]);
    },
    async dispose() {
      disposed = true;
      invalidated.clear();
      const previous = clients;
      clients = new Map();
      for (const [id, client] of previous) retire(id, client);
      await Promise.all(retiring.values());
    },
  };
}
