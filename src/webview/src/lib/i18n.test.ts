// 字典完整性：zh/en 键集必须一致（缺键静默回落英文会造成半翻译 UI）。
import { describe, expect, it } from "vitest";
import { createT, enUS, zhCN } from "./i18n";

describe("i18n dictionaries", () => {
  it("zh/en 键集完全一致", () => {
    expect(Object.keys(enUS).sort()).toEqual(Object.keys(zhCN).sort());
  });

  it("英文副本不含中文", () => {
    const chinese = Object.entries(enUS).filter(([key, value]) => /[\u4e00-\u9fff]/.test(value) && !key.includes("prompt"));
    expect(chinese).toEqual([]);
  });

  it("工作区指令标题稳定，两种语言描述都指向 AGENTS.md", () => {
    expect(zhCN["settings.plugins.builtin.instructions"]).toBe("工作区指令");
    expect(enUS["settings.plugins.builtin.instructions"]).toBe("Workspace instructions");
    expect(zhCN["settings.plugins.builtin.instructions.desc"]).toBe(
      "新会话首次对话时注入工作区指令文件（默认 AGENTS.md，兼容旧文件 AGENT.md）。",
    );
    expect(enUS["settings.plugins.builtin.instructions.desc"]).toBe(
      "Inject the workspace instruction file (AGENTS.md by default; the legacy AGENT.md is still accepted) into the first chat of new sessions.",
    );
    expect(enUS["settings.plugins.builtin.instructions.desc"]).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("产品名统一", () => {
    expect(createT("en-US")("app.name")).toBe("InnocenceHarness");
    expect(createT("zh-CN")("app.name")).toBe("InnocenceHarness");
  });
});
