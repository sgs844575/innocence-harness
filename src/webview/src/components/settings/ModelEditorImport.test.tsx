// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo, ProviderProfile } from "../../../../shared/ipc";
import type { ModelConfigurationMutation } from "../../../../shared/settingsPatch";
import { ModelEditorDialog } from "./ModelEditorDialog";

afterEach(cleanup);

const t = (key: string) => key.replace("settings.models.editor.", "");
const profile: ProviderProfile = {
  id: "service", name: "Local", kind: "openai", apiKey: "", baseURL: "", enabled: true,
  models: [{ id: "active", source: "manual", maxInput: 8192 }],
};
const long = "other-group/" + "z".repeat(200);
const candidates: ModelInfo[] = [
  { id: "active ", source: "fetch" },
  { id: " ", source: "fetch" },
  { id: " unit-a ", source: "preset", contextWindow: 4096, priceInput: 0, inputModalities: ["text"] },
  { id: "unit-a", source: "fetch", contextWindow: 100 },
  { id: "unit-b", source: "fetch", maxOutput: 1024 },
  { id: long, source: "fetch" },
];
const button = (name: string) => screen.getByRole("button", { name });
const tab = (name: string) => screen.getByRole("tab", { name });
const field = (name: string) => screen.getByRole("textbox", { name });
const enter = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

function renderImport() {
  const onClose = vi.fn();
  const onSave = vi.fn(async (_mutation: ModelConfigurationMutation) => {});
  render(<ModelEditorDialog
    t={t} context={{ mode: "import", profile, candidates }} onClose={onClose} onSave={onSave}
  />);
  return { onClose, onSave };
}

describe("模型批量导入", () => {
  it("按标识去重并排除已保存项，只切换筛选结果，跨页保留查询与勾选", () => {
    renderImport();
    expect(screen.getAllByRole("tab")).toHaveLength(5);
    expect(screen.getByRole("tabpanel", { name: "select" })).toBeVisible();
    expect(field("searchId")).toHaveFocus();
    expect(screen.getByRole("status")).toHaveTextContent("selected 3 / 3");
    expect(screen.queryByRole("button", { name: "active" })).toBeNull();
    expect(button("unit-a")).toHaveTextContent("4096 tokens");
    expect(within(button(long)).getByTitle(long)).toHaveTextContent(long);
    enter("searchId", " UNIT ");
    expect(screen.queryByRole("button", { name: long })).toBeNull();
    fireEvent.click(button("none"));
    expect(button("import (1)")).toBeEnabled();
    expect(button("unit-a")).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(tab("defaults"));
    expect(screen.queryByRole("textbox", { name: "id" })).toBeNull();
    enter("contextWindow", "65536");
    fireEvent.click(tab("select"));
    expect(field("searchId")).toHaveValue(" UNIT ");
    fireEvent.click(button("all"));
    expect(button("import (3)")).toBeEnabled();
    enter("searchId", "unknown");
    expect(screen.getByText("noResults")).toBeVisible();
    expect(button("all")).toBeDisabled();
    fireEvent.click(button("reset"));
    expect(field("searchId")).toHaveFocus();
    expect(field("searchId")).toHaveValue("");
    fireEvent.click(tab("defaults"));
    expect(field("contextWindow")).toHaveValue("");
  });

  it("候选支持方向键、首尾键和回车，未勾选阻止鼠标和快捷键提交", () => {
    const { onSave } = renderImport();
    fireEvent.click(button("none"));
    expect(button("import (0)")).toBeDisabled();
    fireEvent.keyDown(field("searchId"), { key: "Enter", ctrlKey: true });
    expect(screen.getByRole("alert")).toHaveTextContent("needSelection");
    expect(field("searchId")).toHaveFocus();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.keyDown(button("unit-a"), { key: "ArrowUp" });
    expect(button(long)).toHaveFocus();
    fireEvent.keyDown(button(long), { key: "ArrowDown" });
    expect(button("unit-a")).toHaveFocus();
    fireEvent.keyDown(button("unit-a"), { key: "End" });
    expect(button(long)).toHaveFocus();
    fireEvent.keyDown(button(long), { key: "Home" });
    expect(button("unit-a")).toHaveFocus();
    fireEvent.keyDown(button("unit-a"), { key: "Enter" });
    expect(button("unit-a")).toHaveAttribute("aria-pressed", "true");
    expect(button("import (1)")).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("依次校验选中模型，错误定位到冲突标识与字段，保存仅补缺省项", async () => {
    const { onSave, onClose } = renderImport();
    fireEvent.click(button(long));
    fireEvent.click(tab("defaults"));
    enter("contextWindow", "8192");
    enter("maxInput", "5120");
    enter("maxOutput", "3072");
    enter("priceInput", "1.25");
    fireEvent.click(tab("capabilities"));
    const group = screen.getByRole("group", { name: "inputs" });
    fireEvent.click(within(group).getByRole("button", { name: "video" }));
    fireEvent.click(button("import (2)"));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("unit-a · maxInput · tooLarge");
    expect(field("maxInput")).toHaveFocus();
    enter("maxInput", "4000");
    fireEvent.click(tab("params"));
    enter("custom", '{"temperature":0.4}');
    fireEvent.keyDown(field("custom"), { key: "Enter", metaKey: true });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledOnce();
    expect(onSave.mock.calls[0]![0]).toMatchObject({
      op: "add", profileId: "service",
      models: [
        { id: "unit-a", source: "preset", maxInput: 4000, maxOutput: 3072, contextWindow: 4096,
          priceInput: 0, inputModalities: ["text"], customParameters: { temperature: 0.4 } },
        { id: "unit-b", source: "fetch", maxInput: 4000, maxOutput: 1024, contextWindow: 8192,
          priceInput: 1.25, inputModalities: ["text", "video"], customParameters: { temperature: 0.4 } },
      ],
    });
    expect(candidates[2]?.id).toBe(" unit-a ");
    expect(profile.models).toEqual([{ id: "active", source: "manual", maxInput: 8192 }]);
  });
});
