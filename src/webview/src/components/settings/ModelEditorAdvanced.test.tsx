// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_PRESET_MIRROR, type ModelInfo, type ProviderProfile } from "../../../../shared/ipc";
import { createT } from "../../lib/i18n";
import { ModelEditorAdvanced } from "./ModelEditorAdvanced";
import { ModelEditorDialog } from "./ModelEditorDialog";
import { createDraft, type EditorIssue, type ModelDraft } from "./modelEditorState";

afterEach(cleanup);

const t = (key: string) => key.replace(/^settings\.models\.editor\./, "");
const button = (name: string) => screen.getByRole("button", { name });
const input = (name: string) => screen.getByRole("textbox", { name });
const change = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const group = (name: string) => within(screen.getByRole("group", { name }));
const activateTab = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));
type Tab = Parameters<typeof ModelEditorAdvanced>[0]["tab"];

function renderPage(tab: Tab, initial: Partial<ModelInfo> = {}, issue?: EditorIssue, translate = t) {
  const model: ModelInfo = { id: "test", source: "manual", ...initial };
  const profile: ProviderProfile = {
    id: "local", name: "Local", kind: PROVIDER_PRESET_MIRROR[0].kind,
    baseURL: "", enabled: true, apiKey: "", models: [model],
  };
  const onChange = vi.fn<(next: ModelDraft) => void>();
  function Harness({ active }: { active: Tab }) {
    const [draft, setDraft] = useState(() => createDraft({ mode: "edit", profile, model }));
    return <ModelEditorAdvanced tab={active} t={translate} profile={profile} draft={draft} issue={issue}
      onChange={(next) => { onChange(next); setDraft(next); }} />;
  }
  const view = render(<Harness active={tab} />);
  return {
    latest: () => onChange.mock.lastCall?.[0],
    switchTo: (active: Tab) => view.rerender(<Harness active={active} />),
  };
}

describe("ModelEditorAdvanced 能力", () => {
  it("分别展示四组声明，显式清空文本输入时提醒对话限制，恢复该组不改变其他组", () => {
    const view = renderPage("capabilities", { inputModalities: ["text"], outputModalities: ["text"] });
    for (const [name, count] of [["inputs", 5], ["outputs", 4], ["features", 6], ["native", 8]] as const) {
      expect(group(name).getAllByRole("button")).toHaveLength(count);
    }
    expect(screen.getByRole("note")).toHaveTextContent("direct noMedia");
    fireEvent.click(group("outputs").getByRole("button", { name: "image" }));
    fireEvent.click(group("inputs").getByRole("button", { name: "text" }));
    expect(screen.getByRole("alert")).toHaveTextContent("noText");
    expect(view.latest()?.inputModalities).toEqual([]);
    expect(screen.getByText("clearSet")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "follow" })[0]);
    expect(view.latest()?.inputModalities).toContain("text");
    expect(view.latest()?.outputModalities).toContain("image");
    expect(screen.getAllByRole("button", { name: "follow" })[0]).toBeDisabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["embedding", "rerank"] as const)("专用 %s 模型不推断文字输出，勾选文本也提示对话不可用", (capability) => {
    renderPage("capabilities", { capabilities: [capability] });
    const output = group("outputs").getByRole("button", { name: "text" });
    expect(output).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(output);
    expect(screen.getByText("noText")).toBeInTheDocument();
  });

  it("并行与工具联动，原生声明独立，不覆盖其他能力", () => {
    const view = renderPage("capabilities", { capabilities: ["streaming"], nativeCapabilities: ["tools"] });
    const tools = group("features").getByRole("button", { name: "tools" });
    const parallel = group("features").getByRole("button", { name: "parallel" });
    fireEvent.click(parallel);
    expect(tools).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(tools);
    expect(parallel).toHaveAttribute("aria-pressed", "false");
    expect(view.latest()?.nativeCapabilities).toEqual(["tools"]);
    fireEvent.click(group("native").getByRole("button", { name: "search" }));
    expect(view.latest()?.nativeCapabilities).toContain("webSearch");
    expect(view.latest()?.capabilities).toEqual(["streaming"]);
  });

  it.each([["zh-CN", "支持的输入", "图片"], ["en-US", "Supported inputs", "Image"]])(
    "%s 使用编辑器字典", (lang, section, title) => {
      renderPage("capabilities", {}, undefined, createT(lang));
      expect(group(section).getByRole("button", { name: title })).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("settings.models.editor.");
    },
  );
});

it("跨页提交逐项定位映射和参数错误，保留级别草稿，写入仅包含实际改动", async () => {
  const model: ModelInfo = {
    id: "edited", source: "manual", capabilities: ["reasoning"],
    reasoningEfforts: ["low", "high"], customParameters: { temperature: 0.5 },
  };
  const profile: ProviderProfile = {
    id: "local", name: "Local", kind: PROVIDER_PRESET_MIRROR[1].kind, apiFormat: "messages",
    baseURL: "", enabled: true, apiKey: "", models: [model],
  };
  const onSave = vi.fn(async () => {});
  render(<ModelEditorDialog t={t} context={{ mode: "edit", profile, model }} onSave={onSave} onClose={() => {}} />);
  activateTab("thinking");
  change(input("customLevel"), "next");
  change(input("map high"), "unsupported");
  activateTab("identity");
  fireEvent.click(button("save"));
  expect(input("map high")).toHaveFocus();
  expect(input("customLevel")).toHaveValue("next");
  expect(screen.getByRole("alert")).toHaveTextContent("effortUnsupported");
  change(input("map high"), "xhigh");
  change(input("budget"), "2048");
  activateTab("params");
  change(input("custom"), '{"headers":{"key":"private"}}');
  activateTab("capabilities");
  fireEvent.click(group("native").getByRole("button", { name: "reasoning" }));
  fireEvent.click(button("save"));
  expect(input("custom")).toHaveFocus();
  expect(screen.getByRole("alert")).toHaveTextContent("unsafe");
  expect(screen.getByRole("alert")).not.toHaveTextContent("private");
  expect(onSave).not.toHaveBeenCalled();
  fireEvent.click(button("clear"));
  fireEvent.click(button("save"));
  await waitFor(() => expect(onSave).toHaveBeenCalledExactlyOnceWith({
    op: "edit", profileId: profile.id, modelId: model.id,
    changes: {
      reasoningParamMap: { high: "xhigh" }, reasoningTokenBudget: 2048, nativeCapabilities: ["reasoning"], customParameters: null,
    },
    expected: {
      reasoningParamMap: null, reasoningTokenBudget: null, nativeCapabilities: null, customParameters: { temperature: 0.5 },
    },
  }));
});

describe("ModelEditorAdvanced 思考", () => {
  it("关闭思考时保存失败不抢占弹窗保存按钮的焦点", () => {
    renderPage("thinking", { capabilities: [] }, { tab: "thinking", field: "save", key: "saveFail" });
    expect(button("enableReasoning")).not.toHaveAttribute("data-field", "save");
    expect(button("enableReasoning")).not.toHaveAttribute("aria-describedby");
  });

  it("从关闭状态启用并聚焦自定义级别，输入法确认不提前添加，回车添加后可切页", () => {
    const view = renderPage("thinking", { capabilities: ["tools"] });
    expect(screen.getByRole("note")).toHaveTextContent("thinkingOff");
    fireEvent.click(button("enableReasoning"));
    expect(view.latest()?.capabilities).toEqual(["tools", "reasoning"]);
    const level = input("customLevel");
    expect(level).toHaveFocus();
    change(level, "  deep  ");
    fireEvent.keyDown(level, { key: "Enter", isComposing: true });
    expect(screen.queryByLabelText("map deep")).toBeNull();
    fireEvent.keyDown(level, { key: "Enter" });
    expect(level).toHaveValue("");
    change(input("map deep"), "strong");
    change(input("budget"), "2048");
    view.switchTo("params");
    view.switchTo("thinking");
    expect(input("map deep")).toHaveValue("strong");
    expect(input("budget")).toHaveValue("2048");
    expect(view.latest()?.reasoningParamMap.deep).toBe("strong");
  });

  it("拒绝保留名和大小写重复的级别，移除所选级别同时清理映射与默认值", () => {
    const view = renderPage("thinking", {
      capabilities: ["reasoning"], reasoningEfforts: ["low", "deep"],
      defaultReasoningEffort: "deep", reasoningParamMap: { deep: "high" },
    });
    const field = input("customLevel");
    for (const name of ["", "default", "constructor", "DEEP"]) {
      change(field, name);
      fireEvent.click(button("addLevel"));
      expect(field).toHaveFocus();
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByRole("alert")).toHaveTextContent("badLevel");
      expect(view.latest()).toBeUndefined();
    }
    fireEvent.click(button("remLevel deep"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(view.latest()?.reasoningEfforts).toEqual(["low"]);
    expect(view.latest()?.reasoningParamMap).toEqual({});
    expect(view.latest()?.defaultReasoningEffort).toBe("");
    expect(button("def")).toHaveTextContent("default");
    expect(field).toHaveFocus();
  });

  it("按预设强度排列，默认级别支持上下移动、选择、Esc 关闭和跟随预设", async () => {
    const view = renderPage("thinking", { capabilities: ["reasoning"], reasoningEfforts: ["high", "deep"] });
    fireEvent.click(button("low"));
    expect(view.latest()?.reasoningEfforts).toEqual(["low", "high", "deep"]);
    const trigger = button("def");
    fireEvent.click(trigger);
    const popup = within(await screen.findByRole("dialog"));
    const high = popup.getByRole("button", { name: "high" });
    const deep = popup.getByRole("button", { name: "deep" });
    fireEvent.keyDown(high, { key: "ArrowDown" });
    expect(deep).toHaveFocus();
    fireEvent.keyDown(deep, { key: "Home" });
    expect(popup.getByRole("button", { name: "default" })).toHaveFocus();
    fireEvent.click(deep);
    expect(view.latest()?.defaultReasoningEffort).toBe("deep");
    expect(trigger).toHaveTextContent("deep");
    fireEvent.click(trigger);
    await waitFor(() => expect(within(screen.getByRole("dialog")).getByRole("button", { name: "deep" })).toHaveFocus());
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
    change(input("budget"), "3072");
    fireEvent.click(button("follow"));
    expect(view.latest()?.reasoningTokenBudget).toBe("");
    expect(view.latest()?.defaultReasoningEffort).toBe("");
  });

  it("参数映射错误精确定位出错级别，保留其他行", () => {
    renderPage("thinking", { capabilities: ["reasoning"], reasoningEfforts: ["low", "high"] },
      { tab: "thinking", field: "reasoningParamMap", key: "effortUnsupported", level: "high" });
    const invalid = input("map high");
    expect(document.querySelector('[data-field="reasoningParamMap"]')).toBe(invalid);
    expect(invalid).toHaveAttribute("aria-describedby", "model-editor-error");
    expect(invalid).toHaveAttribute("aria-invalid", "true");
    expect(input("map low")).not.toHaveAttribute("aria-invalid", "true");
  });
});

describe("ModelEditorAdvanced 自定义参数", () => {
  it("格式化、预览并清空时不丢失嵌套类型，预览文本不解释为标记", () => {
    const view = renderPage("params");
    const field = input("custom");
    expect(screen.getByRole("status")).toHaveTextContent("emptyJson");
    const value = { temperature: 0, options: [false, { label: "<b>raw</b>" }, null] };
    change(field, JSON.stringify(value));
    expect(screen.getByRole("status")).toHaveTextContent("validJson");
    fireEvent.click(button("formatJson"));
    const formatted = JSON.stringify(value, null, 2);
    expect(field).toHaveFocus();
    expect(field).toHaveValue(formatted);
    fireEvent.click(button("showPreview"));
    expect(button("hidePreview")).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector("pre")?.textContent).toBe(formatted);
    expect(document.querySelector("pre b")).toBeNull();
    expect(screen.getByRole("status")).not.toHaveTextContent("raw");
    fireEvent.click(button("hidePreview"));
    expect(document.querySelector("pre")).toBeNull();
    fireEvent.click(button("clear"));
    expect(field).toHaveValue("");
    expect(view.latest()?.customParameters).toBe("");
    expect(screen.queryByRole("button", { name: "showPreview" })).toBeNull();
  });

  it.each([
    ["invalidJson", '{"key": "secret"'],
    ["invalidJson", '["secret"]'],
    ["unsafe", '{"nested":[{"headers":{"key":"secret"}}]}'],
  ])("无效值只提示类别 %s，格式化不修改原文、不回显、不展示先前预览", (key, value) => {
    renderPage("params", { customParameters: { temperature: 0.2 } });
    const field = input("custom");
    fireEvent.click(button("showPreview"));
    change(field, value);
    fireEvent.click(button("formatJson"));
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveValue(value);
    expect(screen.getByRole("status")).toHaveTextContent(key);
    expect(screen.getByRole("status")).not.toHaveTextContent("secret");
    expect(document.querySelector("pre")).toBeNull();
    expect(screen.queryByRole("button", { name: "showPreview" })).toBeNull();
  });

  it("提交错误交由弹窗播报，本页不重复播报", () => {
    renderPage("params", {}, { tab: "params", field: "customParameters", key: "unsafe" });
    expect(input("custom")).toHaveAttribute("aria-describedby", "model-editor-error");
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
