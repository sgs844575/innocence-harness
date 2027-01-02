// QA 独立验证（G-17 · 第二轮）：F-11 更新失败稳定句。包侧真实拒绝必须恰为
// PluginCatalogErrorReasons.updatePreserved（无路径）；宿主把它当稳定句原样
// 透传，不走 unknown-error 分支、不记录含绝对备份路径的日志（C4 / AC-7）。
// 旧句 "…is preserved at <path>" 既不前缀匹配常量，又把宿主路径带进异常文本。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogService } from "@innocenceharness/harness-plugin-catalog";
import { PluginCatalogErrorReasons } from "../shared/pluginCatalogIpc";
import { createPluginSettingsService } from "./pluginCatalogService";

const log = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("./logger", () => ({ logger: { error: log.error, warn: vi.fn(), info: vi.fn() } }));

const oldSentence = "Update failed. The previous installation is preserved at C:\\tmp\\plugins\\.install-abc";
function catalogRejecting(message: string): CatalogService {
  return {
    snapshot: vi.fn(async () => ({ markets: [], installed: [] })),
    addMarket: vi.fn(), refreshMarket: vi.fn(), removeMarket: vi.fn(),
    preview: vi.fn(), discard: vi.fn(), dispose: vi.fn(async () => undefined),
    install: vi.fn(async () => { throw new Error(message); }),
    uninstall: vi.fn(),
  };
}
const api = (catalog: CatalogService) => createPluginSettingsService({ catalog, inventory: async () => [], setEnabled: async () => undefined, changed: vi.fn() });

describe("QA F-11 update-failure stable sentence", () => {
  beforeEach(() => { log.error.mockClear(); });

  it.each([PluginCatalogErrorReasons.updatePreserved, PluginCatalogErrorReasons.updateNeedsRecovery])("passes the specific recovery status through without an unknown-error log: %s", async (reason) => {
    const service = api(catalogRejecting(reason));
    await expect(service.pluginInstall("token")).rejects.toThrow(reason);
    const thrown = await service.pluginInstall("token").catch((error: Error) => error.message);
    expect(thrown).toBe(reason);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("never surfaces the old path-bearing sentence or its backup directory to the renderer or the log", async () => {
    const service = api(catalogRejecting(oldSentence));
    const thrown = await service.pluginInstall("token").catch((error: Error) => error.message);
    // 渲染层只见稳定分类，无路径、无 backup 片段。
    expect(thrown).toBe(PluginCatalogErrorReasons.updatePreserved);
    expect(thrown).not.toMatch(/is preserved at|C:\\|\.install-|backup/i);
    // 宿主日志（若有）同样不得含绝对备份路径或 .install- 目录名。
    const logged = log.error.mock.calls.flat().join(" ");
    expect(logged).not.toMatch(/C:\\|\.install-|is preserved at/i);
  });
});
