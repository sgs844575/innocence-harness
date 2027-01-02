// QA 独立验证（G-17）：AC-7 脱敏边界。渲染层只见稳定分类；宿主日志同样
// 脱敏后再写入——日志经 app:export-logs 平铺复制离开宿主，"仅宿主侧"的
// 豁免不成立（D-4，编排者已裁定为缺陷）。本套件钉住两侧都不回显敏感内容。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogService } from "@innocenceharness/harness-plugin-catalog";
import { PluginCatalogErrorReasons } from "../shared/pluginCatalogIpc";
import { createPluginSettingsService } from "./pluginCatalogService";

const log = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("./logger", () => ({ logger: { error: log.error, warn: vi.fn(), info: vi.fn() } }));

const secretUrl = "https://user:token-value@git.example.org/private/repo.git?key=secret-value";
const rawDetail = `fatal: unable to access '${secretUrl}': Bearer abc.def token=private-value ${"${HOME}"}`;
function catalogThrowing(message: string): CatalogService {
  return {
    snapshot: vi.fn(async () => ({ markets: [], installed: [] })),
    addMarket: vi.fn(), refreshMarket: vi.fn(), removeMarket: vi.fn(),
    preview: vi.fn(async () => { throw new Error(message); }),
    install: vi.fn(async () => { throw new Error(message); }),
    discard: vi.fn(async () => { throw new Error(message); }),
    uninstall: vi.fn(async () => { throw new Error(message); }),
    dispose: vi.fn(async () => undefined),
  };
}
const api = (catalog: CatalogService) => createPluginSettingsService({ catalog, inventory: async () => [], setEnabled: async () => undefined, changed: vi.fn() });

describe("QA AC-7 renderer never sees raw detail", () => {
  beforeEach(() => { log.error.mockClear(); });
  it.each([
    ["pluginPreview", PluginCatalogErrorReasons.sourceUnavailable],
    ["pluginInstall", PluginCatalogErrorReasons.updatePreserved],
    ["pluginDiscard", PluginCatalogErrorReasons.sourceUnavailable],
    ["pluginUninstall", PluginCatalogErrorReasons.sourceUnavailable],
  ] as const)("wraps an unknown %s failure with the safe classification only", async (method, fallback) => {
    const service = api(catalogThrowing(rawDetail));
    const call = method === "pluginPreview" ? service.pluginPreview({ url: "https://git.example.org/repo.git" })
      : method === "pluginInstall" ? service.pluginInstall("token")
      : method === "pluginDiscard" ? service.pluginDiscard("token")
      : service.pluginUninstall("managed");
    await expect(call).rejects.toThrow(fallback);
    const thrown = await call.catch((error: Error) => error.message);
    expect(thrown).not.toMatch(/token-value|secret-value|abc\.def|private-value|\$\{HOME\}|user:token/);
  });

  it("passes a stable prefixed sentence through verbatim without logging raw detail", async () => {
    const expired = `${PluginCatalogErrorReasons.previewExpired} Preview the repository again.`;
    const service = api(catalogThrowing(expired));
    await expect(service.pluginPreview({ url: "https://git.example.org/repo.git" })).rejects.toThrow(expired);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("D-4: the host log line for an unknown error is sanitized, keeping the safe context", async () => {
    const service = api(catalogThrowing(rawDetail));
    await expect(service.pluginPreview({ url: "https://git.example.org/repo.git" })).rejects.toThrow(PluginCatalogErrorReasons.sourceUnavailable);
    expect(log.error).toHaveBeenCalledTimes(1);
    const logged = log.error.mock.calls[0].join(" ");
    // 日志会经导出离开宿主：凭据 URL / Bearer / token / 环境引用一律不得出现。
    expect(logged).not.toMatch(/token-value|secret-value|abc\.def|private-value|\$\{HOME\}|user:token/);
    expect(logged).toContain("plugin preview failed");
    expect(logged).toContain("[redacted]");
  });

  it.each([
    ["pluginInstall", "plugin install failed"],
    ["pluginDiscard", "plugin discard failed"],
    ["pluginUninstall", "plugin uninstall failed"],
  ] as const)("D-4: the %s host log line is sanitized too", async (method, context) => {
    const service = api(catalogThrowing(rawDetail));
    const call = method === "pluginInstall" ? service.pluginInstall("token")
      : method === "pluginDiscard" ? service.pluginDiscard("token")
      : service.pluginUninstall("managed");
    await expect(call).rejects.toThrow();
    expect(log.error).toHaveBeenCalledTimes(1);
    const logged = log.error.mock.calls[0].join(" ");
    expect(logged).toContain(context);
    expect(logged).not.toMatch(/token-value|secret-value|abc\.def|private-value|\$\{HOME\}|user:token/);
  });
});
