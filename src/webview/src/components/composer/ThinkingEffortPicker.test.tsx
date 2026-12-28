// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessSettings, ModelInfo } from "../../../../shared/ipc";
import { createT } from "../../lib/i18n";
import { ThinkingEffortPicker } from "./ThinkingEffortPicker";

const t = createT("zh-CN");
const trigger = () => screen.getByRole("button", { name: "思考强度" });
function settings(extra: Partial<ModelInfo> = {}): HarnessSettings {
  return {
    profiles: ["one", "two"].map((id) => ({
      id, name: id, enabled: true, kind: "openai", baseURL: "", apiKey: "",
      models: [{ id: "same", source: "manual", reasoning: true, reasoningEfforts: ["off", "low", "custom"],
        defaultReasoningEffort: "custom", ...extra }],
    })),
    activeProfileId: "two", activeModel: "same", reasoningEffort: "high", workspaceRoot: "", permissionMode: "ask",
  };
}

afterEach(cleanup);
describe("按服务和模型选择思考级别", () => {
  it("展示该模型的默认和自定义级别，选择不修改全局档位", async () => {
    const patch = vi.fn();
    render(<ThinkingEffortPicker t={t} settings={settings()} onPatchSettings={patch} />);
    expect(trigger().textContent).toContain("custom");
    fireEvent.click(trigger());
    const entries = screen.getAllByRole("option");
    expect(entries.map((button) => button.textContent)).toEqual(["跟随模型", "关闭", "低", "custom"]);
    expect(entries[0].getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(entries[0]));
    fireEvent.keyDown(entries[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(entries[1]);
    fireEvent.click(entries[1]);
    expect(patch).toHaveBeenCalledWith({ modelConfiguration: {
      op: "edit", profileId: "two", modelId: "same", changes: { selectedReasoningEffort: "off" },
      expected: { selectedReasoningEffort: null },
    } });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("跟随模型时清除手选值，不回退到旧全局选择", () => {
    const patch = vi.fn();
    const view = render(<ThinkingEffortPicker t={t} settings={settings({ selectedReasoningEffort: "low" })} onPatchSettings={patch} />);
    expect(trigger().textContent).toBe("低");
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("option", { name: "跟随模型" }));
    expect(patch.mock.calls[0][0].modelConfiguration).toMatchObject({
      changes: { selectedReasoningEffort: "" }, expected: { selectedReasoningEffort: "low" },
    });
    view.rerender(<ThinkingEffortPicker t={t} settings={settings({
      reasoningEfforts: undefined, selectedReasoningEffort: "", defaultReasoningEffort: undefined,
    })} onPatchSettings={patch} />);
    expect(trigger().textContent).toBe("跟随模型");
  });

  it.each([{ reasoning: false }, { capabilities: [] }, { reasoningEffortFixed: true }, { reasoningEfforts: [] }])(
    "显式关闭或固定时禁用菜单 %#", (extra) => {
      render(<ThinkingEffortPicker t={t} settings={settings(extra)} onPatchSettings={vi.fn()} />);
      expect(trigger().hasAttribute("disabled")).toBe(true);
      fireEvent.click(trigger());
      expect(screen.queryByRole("listbox")).toBeNull();
    });

  it("旧模型未限制级别时沿用旧值，并支持键盘操作和 Esc 取消", async () => {
    const patch = vi.fn();
    render(<ThinkingEffortPicker t={t} settings={settings({ reasoningEfforts: undefined, defaultReasoningEffort: undefined })}
      onPatchSettings={patch} />);
    expect(trigger().textContent).toBe("高");
    fireEvent.click(trigger());
    const high = screen.getByRole("option", { name: "高" });
    await waitFor(() => expect(document.activeElement).toBe(high));
    fireEvent.keyDown(high, { key: "End" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "最高" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(patch).not.toHaveBeenCalled();
  });

  it("缩小输出上限后不能下发不支持的旧档位，改用接口映射后可以选", () => {
    const source = settings({ reasoningEfforts: undefined, defaultReasoningEffort: undefined, maxOutput: 512 });
    source.profiles[1].apiFormat = "messages";
    const patch = vi.fn();
    const view = render(<ThinkingEffortPicker t={t} settings={source} onPatchSettings={patch} />);
    expect(trigger().textContent).toBe("跟随模型");
    fireEvent.click(trigger());
    expect(screen.getAllByRole("option").map((button) => button.textContent)).toEqual(["跟随模型"]);
    const mapped = structuredClone(source);
    mapped.profiles[1].models[0].reasoningParamMap = { high: "high" };
    view.rerender(<ThinkingEffortPicker t={t} settings={mapped} onPatchSettings={patch} />);
    expect(screen.getAllByRole("option").map((button) => button.textContent)).toEqual(["跟随模型", "高"]);
  });

  it("接口切换后允许清除过期的手选值，不再把它作为可选项", () => {
    const source = settings({ selectedReasoningEffort: "custom", defaultReasoningEffort: undefined });
    source.profiles[1].apiFormat = "native-generative";
    const patch = vi.fn();
    render(<ThinkingEffortPicker t={t} settings={source} onPatchSettings={patch} />);
    fireEvent.click(trigger());
    expect(screen.queryByRole("option", { name: "custom" })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "跟随模型" }));
    expect(patch.mock.calls[0][0].modelConfiguration).toMatchObject({
      changes: { selectedReasoningEffort: "" }, expected: { selectedReasoningEffort: "custom" },
    });
  });
});
