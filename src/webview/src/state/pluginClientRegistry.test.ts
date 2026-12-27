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
      ...["", ".hidden", "../escape", "bad?id", "a@b", "a#b", "a:80", "bad%2fid", "a\\b"].map((id) => entry(id)),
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
    await registry.refresh(async () => { throw new Error("inventory unavailable"); });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(publish.mock.lastCall![0].panels).toEqual([]);
    registry.dispose();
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
});
