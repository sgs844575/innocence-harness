import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogService, Marketplace } from "@innocenceharness/harness-plugin-catalog";
import { PluginCatalogErrorReasons } from "../shared/pluginCatalogIpc";
import { createPluginSettingsService } from "./pluginCatalogService";

const log = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("./logger", () => ({ logger: { error: log.error, warn: vi.fn(), info: vi.fn() } }));

const market = (overrides?: Partial<Marketplace>): Marketplace => ({ id: "market", title: "Market", source: { url: "https://git.example.org/market.git" }, updatedAt: "2026-01-01", entries: [], ...overrides });
describe("plugin settings adapter", () => {
  beforeEach(() => { log.error.mockClear(); });
  it("passes stable prefixed reasons through and logs only sanitized failure details", async () => {
    const expired = "Install preview expired. Preview the repository again.";
    const rootChanged = "Plugin root changed. Preview the repository again.";
    const secretUrl = "https://user:token-value@git.example.org/private/repo.git?key=secret-value";
    const rawDetail = `fatal: unable to access '${secretUrl}': Bearer abc.def token=private-value ${"${HOME}"}`;
    const catalog: CatalogService = {
      snapshot: vi.fn(async () => ({ markets: [], installed: [] })),
      addMarket: vi.fn(async () => undefined), refreshMarket: vi.fn(async () => undefined), removeMarket: vi.fn(async () => undefined),
      preview: vi.fn().mockRejectedValueOnce(new Error(expired)).mockRejectedValueOnce(new Error(rootChanged)).mockRejectedValueOnce(new Error(rawDetail)),
      install: vi.fn(async () => { throw new Error("unrelated install exception"); }),
      discard: vi.fn(async () => { throw new Error("fs exception /private/path"); }),
      uninstall: vi.fn(async () => { throw new Error("EACCES /private/path"); }), dispose: vi.fn(async () => undefined),
    };
    const api = createPluginSettingsService({ catalog, inventory: async () => [], setEnabled: async () => undefined, changed: vi.fn() });
    await expect(api.pluginPreview({ url: "https://git.example.org/repo.git" })).rejects.toThrow(expired);
    await expect(api.pluginPreview({ url: "https://git.example.org/repo.git" })).rejects.toThrow(rootChanged);
    await expect(api.pluginPreview({ url: "https://git.example.org/repo.git" })).rejects.toThrow(PluginCatalogErrorReasons.sourceUnavailable);
    await expect(api.pluginInstall("token")).rejects.toThrow(PluginCatalogErrorReasons.updatePreserved);
    await expect(api.pluginDiscard("token")).rejects.toThrow(PluginCatalogErrorReasons.sourceUnavailable);
    await expect(api.pluginUninstall("managed")).rejects.toThrow(PluginCatalogErrorReasons.sourceUnavailable);
    expect(log.error).toHaveBeenCalledTimes(4);
    const logged = log.error.mock.calls.flat().join(" ");
    expect(logged).toContain("plugin preview failed");
    expect(logged).toContain("[redacted]");
    expect(logged).not.toMatch(/token-value|secret-value|abc\.def|private-value|\$\{HOME\}|user:token/);
  });

  it("passes the update-preserved sentence through verbatim without logging it as unknown", async () => {
    const stable = PluginCatalogErrorReasons.updatePreserved;
    const catalog: CatalogService = {
      snapshot: vi.fn(), addMarket: vi.fn(), refreshMarket: vi.fn(), removeMarket: vi.fn(),
      preview: vi.fn(), install: vi.fn(async () => { throw new Error(stable); }), discard: vi.fn(), uninstall: vi.fn(), dispose: vi.fn(),
    };
    const api = createPluginSettingsService({ catalog, inventory: async () => [], setEnabled: async () => undefined, changed: vi.fn() });
    const error = await api.pluginInstall("token").catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(stable);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("sanitizes catalog text and rechecks the report after uninstall", async () => {
    const metadata = {
      name: "sample", title: "Sample token=private", description: "Guide ${HOME}", version: "1.0.0", format: "bundle" as const,
      components: ["skills"], unsupported: ["unsupported Bearer private"], installable: true,
      loadable: [{ kind: "skill" as const, file: "skills/review/SKILL.md" }], skipped: [], manifest: { chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] },
    };
    let installed = true;
    const catalog: CatalogService = {
      snapshot: vi.fn(async () => ({ markets: [], installed: installed ? [{ ...metadata, id: "managed", source: { url: "https://git.example.org/repo.git" }, commit: "a".repeat(40), installedAt: "2026-01-01" }] : [] })),
      addMarket: vi.fn(), refreshMarket: vi.fn(), removeMarket: vi.fn(), preview: vi.fn(), discard: vi.fn(), dispose: vi.fn(),
      install: vi.fn(), uninstall: vi.fn(async () => { installed = false; }),
    };
    const changed = vi.fn(); const verify = vi.fn(async () => !installed);
    const api = createPluginSettingsService({ catalog, inventory: async () => [], setEnabled: async () => undefined, changed, uninstallVerification: verify });
    const before = await api.pluginCatalogSnapshot(true);
    expect(before.installed[0]?.title).not.toContain("private");
    expect(before.installed[0]?.description).not.toContain("${HOME}");
    await api.pluginUninstall("managed");
    expect(verify).toHaveBeenCalledWith("managed");
    expect(changed).toHaveBeenCalledOnce();
    expect((await api.pluginCatalogSnapshot()).installed).toEqual([]);
    catalog.preview = vi.fn(async () => ({ ...metadata, token: "t", id: "managed", source: { url: "https://git.example.org/repo.git" }, commit: "a".repeat(40), replacing: false }));
    const preview = await api.pluginPreview({ url: "https://git.example.org/repo.git" });
    expect(preview.title).not.toContain("private");
    expect(preview.description).not.toContain("${HOME}");
  });

  it("protects required and project-controlled plugins, updates an editable plugin and emits a change", async () => {
    const setEnabled = vi.fn(async () => undefined); const changed = vi.fn();
    const api = createPluginSettingsService({ catalog: {} as CatalogService, setEnabled, changed, inventory: async () => [
      { id: "core", title: "Core", core: true, toggleable: false, client: false, state: "active", via: "default" },
      { id: "project", title: "Project", core: false, toggleable: true, client: false, state: "disabled-by-config", via: "project" },
      { id: "editable", title: "Editable", core: false, toggleable: true, client: false, state: "active", via: "default" },
    ] });
    await expect(api.pluginSetEnabled("core", false)).rejects.toThrow();
    await expect(api.pluginSetEnabled("project", true)).rejects.toThrow("project");
    await expect(api.pluginSetEnabled("unknown", true)).rejects.toThrow();
    expect(setEnabled).not.toHaveBeenCalled();
    await api.pluginSetEnabled("editable", false);
    expect(setEnabled).toHaveBeenCalledWith("editable", false);
    expect(changed).toHaveBeenCalledTimes(1);
  });
  it("serves repeat snapshots from cache and recomputes after a mutation or an explicit force", async () => {
    let snapshots = 0; let inventories = 0;
    const catalog: CatalogService = {
      snapshot: vi.fn(async () => { snapshots += 1; return { markets: [market()], installed: [] }; }),
      addMarket: vi.fn(async () => undefined), refreshMarket: vi.fn(async () => undefined), removeMarket: vi.fn(async () => undefined),
      preview: vi.fn(), install: vi.fn(async () => undefined), discard: vi.fn(async () => undefined), uninstall: vi.fn(async () => undefined), dispose: vi.fn(async () => undefined),
    };
    const api = createPluginSettingsService({ catalog, inventory: async () => { inventories += 1; return []; }, setEnabled: async () => undefined, changed: () => undefined });
    await api.pluginCatalogSnapshot();
    await api.pluginCatalogSnapshot();
    expect(snapshots).toBe(1);
    expect(inventories).toBe(1);
    await api.pluginCatalogSnapshot(true);
    expect(snapshots).toBe(2);
    await api.pluginMarketRemove("market");
    await api.pluginCatalogSnapshot();
    expect(snapshots).toBe(3);
    expect(inventories).toBe(3);
  });
  it("keeps snapshots uncached while a background market sync is in flight", async () => {
    let snapshots = 0;
    const catalog: CatalogService = {
      snapshot: vi.fn(async () => { snapshots += 1; return { markets: [market({ syncing: true })], installed: [] }; }),
      addMarket: vi.fn(async () => undefined), refreshMarket: vi.fn(async () => undefined), removeMarket: vi.fn(async () => undefined),
      preview: vi.fn(), install: vi.fn(async () => undefined), discard: vi.fn(async () => undefined), uninstall: vi.fn(async () => undefined), dispose: vi.fn(async () => undefined),
    };
    const api = createPluginSettingsService({ catalog, inventory: async () => [], setEnabled: async () => undefined, changed: () => undefined });
    await api.pluginCatalogSnapshot();
    await api.pluginCatalogSnapshot();
    expect(snapshots).toBe(2);
  });
});
