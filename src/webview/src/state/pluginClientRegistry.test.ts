import { describe, expect, it, vi } from "vitest";
import type { PluginInventoryEntry } from "../../../shared/ipc";
import {
  createPluginClientRegistry,
  type PluginClientApi,
  type PluginClientLoader,
} from "./pluginClientRegistry";

function entry(id: string, overrides: Partial<PluginInventoryEntry> = {}): PluginInventoryEntry {
  return { id, title: id, client: true, core: false, toggleable: true, state: "active", via: "default", ...overrides };
}

const slot = { id: "panel", labelKey: "panel.title", render: () => "Content" };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("plugin client registry", () => {
  it("only loads active, addressable clients from the plugin protocol and scopes duplicate slot names", async () => {
    const loader = vi.fn<PluginClientLoader>(async () => ({
      default: (api) => {
        api.registerPanel(slot);
        api.registerSettingsSection({ ...slot, icon: () => null });
      },
    }));
    const publish = vi.fn();
    const registry = createPluginClientRegistry(loader, publish);
    await registry.refresh(async () => [
      entry("diary"), entry("diary"), entry("other.notes"),
      entry("no-ui", { client: false }), entry("paused", { state: "disabled-by-config" }),
      entry("invalid", { state: "config-invalid" }), entry("dependency", { state: "dependency-disabled" }),
      ...["", ".hidden", "../escape", "bad?id", "a@b", "a#b", "a:80", "bad%2fid", "a\\b", "trailing."].map((id) => entry(id)),
      entry(null as never), entry(123 as never), entry("fake", { client: "false" as never }),
    ]);
    expect(loader.mock.calls.map(([url]) => url.split("?")[0])).toEqual([
      "innocenceharness-plugin://diary/dist/client.js",
      "innocenceharness-plugin://other.notes/dist/client.js",
    ]);
    const snapshot = publish.mock.lastCall![0];
    for (const slots of [snapshot.panels, snapshot.settings]) {
      expect(slots).toMatchObject([{ key: "diary:panel" }, { key: "other.notes:panel" }]);
      expect(slots[0].render()).toBe("Content");
    }
    registry.dispose();
  });

  it("unregisters contributions idempotently and resolves exact cards before more general prefixes", async () => {
    let remove: () => void;
    const publish = vi.fn();
    const registry = createPluginClientRegistry(async () => ({
      default: (api) => {
        remove = api.registerPanel(slot);
        api.registerToolCardPrefix("read", { title: "General" });
        api.registerToolCardPrefix("read.", { title: "Scoped" });
        api.registerToolCard("read.file", { title: "Exact", renderResult: false });
      },
    }), publish);
    await registry.refresh(async () => [entry("reader")]);
    const { toolCardFor } = publish.mock.lastCall![0];
    expect(toolCardFor("read.file")).toEqual({ title: "Exact", renderResult: false });
    expect(toolCardFor("read.other")).toEqual({ title: "Scoped" });
    expect(toolCardFor("reading")).toEqual({ title: "General" });
    expect(toolCardFor("none")).toBeUndefined();
    remove!();
    remove!();
    expect(publish.mock.lastCall![0].panels).toEqual([]);
    await registry.refresh(async () => []);
    expect(publish.mock.lastCall![0].toolCardFor("read.file")).toBeUndefined();
    registry.dispose();
  });

  it("isolates a missing module, malformed slot, partial registration and throwing cleanup", async () => {
    const publish = vi.fn();
    const cleanup = vi.fn();
    const registry = createPluginClientRegistry(async (url) => {
      const id = new URL(url).hostname;
      if (id === "missing") throw new Error("missing");
      return {
        default: (api) => {
          api.registerPanel(slot);
          if (id === "broken") throw new Error("registration failed");
          if (id === "invalid") api.registerSettingsSection({ ...slot, render: undefined as never });
          if (id === "cleanup") return () => { throw new Error("cleanup failed"); };
          return cleanup;
        },
      };
    }, publish);
    await registry.refresh(async () => ["missing", "broken", "invalid", "cleanup", "ok"].map((id) => entry(id)));
    expect(publish.mock.lastCall![0].panels).toMatchObject([{ key: "cleanup:panel" }, { key: "ok:panel" }]);
    const snapshot = publish.mock.lastCall![0];
    await registry.refresh(async () => { throw new Error("inventory unavailable"); });
    expect(publish.mock.lastCall![0]).toBe(snapshot);
    expect(cleanup).not.toHaveBeenCalled();
    await registry.refresh(async () => []);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(publish.mock.lastCall![0].panels).toEqual([]);
    registry.dispose();
  });

  it("相同清单不发布新快照，增删和重排其他插件保留已有插槽引用", async () => {
    const publish = vi.fn();
    const cleanup = vi.fn();
    const loader = vi.fn<PluginClientLoader>(async (url) => ({
      default(api) {
        const id = new URL(url).hostname;
        api.registerPanel(slot);
        api.registerSettingsSection(slot);
        api.registerToolCard("shared", { title: id });
        return () => cleanup(id);
      },
    }));
    const registry = createPluginClientRegistry(loader, publish);
    await registry.refresh(async () => [entry("a"), entry("b")]);
    const before = publish.mock.lastCall![0];
    publish.mockClear();
    await registry.refresh(async () => [entry("a", { title: "New title" }), entry("b")]);
    expect(publish).not.toHaveBeenCalled();
    expect(loader).toHaveBeenCalledTimes(2);
    await registry.refresh(async () => [entry("b"), entry("a")]);
    expect(publish.mock.lastCall![0].toolCardFor("shared").title).toBe("a");
    expect(publish.mock.lastCall![0].panels[1]).toBe(before.panels[0]);
    await registry.refresh(async () => [entry("c"), entry("a")]);
    expect(loader).toHaveBeenCalledTimes(3);
    expect(cleanup.mock.calls).toEqual([["b"]]);
    expect(publish.mock.lastCall![0].settings[1]).toBe(before.settings[0]);
    expect(publish.mock.calls.every(([s]) => s.panels.includes(before.panels[0]))).toBe(true);
    await registry.dispose();
  });

  it("合并乱序刷新和失败清单积压的热更新，仅重载指定模块", async () => {
    const cleanup = vi.fn();
    const loader = vi.fn<PluginClientLoader>(async (url) => ({
      default(api) {
        api.registerPanel(slot);
        return () => cleanup(new URL(url).hostname);
      },
    }));
    const publish = vi.fn();
    const registry = createPluginClientRegistry(loader, publish);
    const inventory = async () => ["a", "b", "c"].map((id) => entry(id));
    await registry.refresh(inventory);
    const stable = publish.mock.lastCall![0].panels[2];
    await registry.refresh(async () => { throw new Error("offline"); }, "a");
    expect(cleanup).not.toHaveBeenCalled();
    const slow = deferred<PluginInventoryEntry[]>();
    const first = registry.refresh(() => slow.promise, "b");
    await registry.refresh(inventory);
    slow.resolve([]);
    await first;
    expect(cleanup.mock.calls).toEqual([["a"], ["b"]]);
    expect(loader.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(["a", "b", "c", "a", "b"]);
    expect(loader.mock.calls[3][0]).not.toBe(loader.mock.calls[0][0]);
    expect(publish.mock.lastCall![0].panels[2]).toBe(stable);
    await registry.dispose();
  });

  it("模块注册失败后重试不影响其他模块，失败时的部分注册从未出现", async () => {
    const publish = vi.fn();
    let fail = true;
    const loader = vi.fn<PluginClientLoader>(async (url) => ({
      default(api) {
        api.registerPanel(slot);
        if (new URL(url).hostname === "broken" && fail) throw new Error("not ready");
      },
    }));
    const registry = createPluginClientRegistry(loader, publish);
    const inventory = async () => [entry("broken"), entry("ok")];
    await registry.refresh(inventory);
    const stable = publish.mock.lastCall![0].panels[0];
    expect(stable.key).toBe("ok:panel");
    fail = false;
    await registry.refresh(inventory);
    expect(publish.mock.lastCall![0].panels[1]).toBe(stable);
    expect(loader.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(["broken", "ok", "broken"]);
    expect(loader.mock.calls[0][0]).not.toBe(loader.mock.calls[2][0]);
    await registry.dispose();
  });

  it("reloads fresh code, drops disabled slots and ignores late callbacks from old registrations", async () => {
    const cleanup = vi.fn();
    const publish = vi.fn();
    const registrations: PluginClientApi[] = [];
    const loader = vi.fn<PluginClientLoader>(async () => ({
      default: (api) => {
        registrations.push(api);
        api.registerPanel(slot);
        return cleanup;
      },
    }));
    const registry = createPluginClientRegistry(loader, publish);
    const inventory = async () => [entry("notes")];
    await registry.refresh(inventory);
    await registry.refresh(async () => [entry("notes", { state: "disabled-by-config" })]);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(publish.mock.lastCall![0].panels).toEqual([]);
    await registry.refresh(inventory);
    expect(loader.mock.calls[1][0]).not.toBe(loader.mock.calls[0][0]);
    registrations[0].registerPanel({ ...slot, id: "stale" });
    expect(publish.mock.lastCall![0].panels).toHaveLength(1);
    registry.dispose();
    registry.dispose();
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it("discards stale inventory and delayed imports before calling registration", async () => {
    const register = vi.fn();
    const publish = vi.fn();
    let resolveModule!: (value: { default: typeof register }) => void;
    let resolveInventory!: (value: PluginInventoryEntry[]) => void;
    const loader = vi.fn<PluginClientLoader>(() => new Promise((resolve) => { resolveModule = resolve; }));
    const registry = createPluginClientRegistry(loader, publish);
    const old = registry.refresh(() => new Promise((resolve) => { resolveInventory = resolve; }));
    const pending = registry.refresh(async () => [entry("current")]);
    resolveInventory([entry("old")]);
    await old;
    expect(loader).toHaveBeenCalledTimes(1);
    await registry.refresh(async () => []);
    resolveModule({ default: register });
    await pending;
    expect(register).not.toHaveBeenCalled();
    expect(publish.mock.lastCall![0].panels).toEqual([]);
    registry.dispose();
  });

  it("releases a late registration without publishing to an unmounted owner", async () => {
    const publish = vi.fn();
    const cleanup = vi.fn();
    let finish!: (release: () => void) => void;
    let registered!: () => void;
    const started = new Promise<void>((resolve) => { registered = resolve; });
    const registry = createPluginClientRegistry(async () => ({
      default: (api) => {
        api.registerPanel(slot);
        registered();
        return new Promise<() => void>((resolve) => { finish = resolve; });
      },
    }), publish);
    const pending = registry.refresh(async () => [entry("slow")]);
    await started;
    registry.dispose();
    publish.mockClear();
    finish(cleanup);
    await pending;
    expect(cleanup).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
  });

  it("普通刷新复用在途加载，热更新不受旧导入阻塞，旧导入失败不撤下新实例", async () => {
    const first = deferred<Awaited<ReturnType<PluginClientLoader>>>();
    const publish = vi.fn();
    const loader = vi.fn<PluginClientLoader>(async () => ({ default: (api) => api.registerPanel(slot) }));
    loader.mockImplementationOnce(() => first.promise);
    const registry = createPluginClientRegistry(loader, publish);
    const inventory = async () => [entry("a")];
    const initial = registry.refresh(inventory);
    await Promise.resolve();
    await registry.refresh(inventory);
    expect(loader).toHaveBeenCalledOnce();
    await registry.refresh(inventory, "a");
    const current = publish.mock.lastCall![0];
    expect(current.panels).toHaveLength(1);
    first.reject(new Error("stale"));
    await initial;
    expect(publish.mock.lastCall![0]).toBe(current);
    await registry.dispose();
  });

  it("清理完成前不重新激活同一插件，其他插件可以独立注册，清理报错也能恢复", async () => {
    const cleanup = deferred();
    const removing = deferred();
    const independent = deferred();
    const calls: string[] = [];
    const publish = vi.fn();
    const registry = createPluginClientRegistry(async (url) => ({
      default(api) {
        const id = new URL(url).hostname;
        calls.push(id);
        api.registerPanel(slot);
        if (id === "other") independent.resolve();
        if (id === "slow" && calls.length === 1) return async () => {
          removing.resolve();
          await cleanup.promise;
          throw new Error("cleanup failed");
        };
      },
    }), publish);
    await registry.refresh(async () => [entry("slow")]);
    const reload = registry.refresh(async () => [entry("slow"), entry("other")], "slow");
    await Promise.all([removing.promise, independent.promise]);
    expect(calls).toEqual(["slow", "other"]);
    expect(publish.mock.lastCall![0].panels.some((item: { key: string }) => item.key === "slow:panel")).toBe(false);
    cleanup.resolve();
    await reload;
    expect(calls).toEqual(["slow", "other", "slow"]);
    expect(publish.mock.lastCall![0].panels.map((item: { key: string }) => item.key)).toEqual(["slow:panel", "other:panel"]);
    await registry.dispose();
  });

  it("连续失效只启动最终版本，等待已开始的注册和迟到的清理", async () => {
    const registering = deferred();
    const finishRegistration = deferred();
    const releasing = deferred();
    const finishRelease = deferred();
    const order: string[] = [];
    const publish = vi.fn();
    const registry = createPluginClientRegistry(async () => ({
      async default(api) {
        api.registerPanel(slot);
        order.push("start");
        if (order.length !== 1) return;
        registering.resolve();
        await finishRegistration.promise;
        return async () => {
          order.push("release");
          releasing.resolve();
          await finishRelease.promise;
          order.push("end");
        };
      },
    }), publish);
    const inventory = async () => [entry("a")];
    const initial = registry.refresh(inventory);
    await registering.promise;
    const second = registry.refresh(inventory, "a");
    await Promise.resolve();
    const last = registry.refresh(inventory, "a");
    await Promise.resolve();
    finishRegistration.resolve();
    await releasing.promise;
    expect(order).toEqual(["start", "release"]);
    expect(publish.mock.calls.every(([state]) => state.panels.length === 0)).toBe(true);
    finishRelease.resolve();
    await Promise.all([initial, second, last]);
    expect(order).toEqual(["start", "release", "end", "start"]);
    expect(publish.mock.lastCall![0].panels).toHaveLength(1);
    await registry.dispose();
  });

  it("释放立即停止发布并等待异步注册的清理，不等待尚未导入的模块", async () => {
    const pending = deferred<Awaited<ReturnType<PluginClientLoader>>>();
    const imported = vi.fn();
    const started = deferred();
    const finish = deferred();
    const releasing = deferred();
    const cleanup = vi.fn(async () => {
      releasing.resolve();
      await finish.promise;
    });
    const publish = vi.fn();
    const registry = createPluginClientRegistry(async (url) => new URL(url).hostname === "stalled"
      ? pending.promise
      : { async default(api) { api.registerPanel(slot); started.resolve(); await Promise.resolve(); return cleanup; } }, publish);
    const refresh = registry.refresh(async () => [entry("ready"), entry("stalled")]);
    await started.promise;
    const first = registry.dispose();
    const second = registry.dispose();
    const settled = vi.fn();
    const drained = Promise.all([first, second]).then(settled);
    publish.mockClear();
    await releasing.promise;
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    finish.resolve();
    await drained;
    pending.resolve({ default: imported });
    await refresh;
    expect(cleanup).toHaveBeenCalledOnce();
    expect(imported).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
});
