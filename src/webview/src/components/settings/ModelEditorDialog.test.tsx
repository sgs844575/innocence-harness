// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo, ProviderProfile } from "../../../../shared/ipc";
import type { ModelConfigurationMutation } from "../../../../shared/settingsPatch";
import { ModelEditorDialog } from "./ModelEditorDialog";

afterEach(cleanup);

const item: ModelInfo = { id: "alpha", name: "Alpha", source: "fetch", contextWindow: 8192, priceInput: 2 };
const profile: ProviderProfile = {
  id: "current", name: "Local", models: [item], enabled: true, kind: "openai", apiKey: "", baseURL: "",
};
const t = (key: string) => key.replace("settings.models.editor.", "");
const add = { mode: "add" as const, profile };
const edit = { mode: "edit" as const, profile, model: item };
const defaults = { t, context: add, onClose: () => {}, onSave: async (_mutation: ModelConfigurationMutation) => {} };
const button = (name: string) => screen.getByRole("button", { name });
const tab = (name: string) => screen.getByRole("tab", { name });
const field = (name: string) => screen.getByRole("textbox", { name });
const enter = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const save = () => fireEvent.click(button("save"));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("模型配置对话框", () => {
  it("默认聚焦模型标识，校验必填和重复，三个限制独立保存，单价支持零和留空", async () => {
    const onSave = vi.fn(defaults.onSave);
    render(<ModelEditorDialog {...defaults} onSave={onSave} />);
    expect(screen.getByRole("dialog", { name: "add" })).toHaveAttribute("aria-modal", "true");
    expect(field("id")).toHaveFocus();
    expect(screen.getAllByRole("tab")).toHaveLength(4);
    save();
    expect(screen.getByRole("alert")).toHaveTextContent("idRequired");
    enter("id", " alpha ");
    save();
    expect(field("id")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("duplicate");
    enter("id", "new-model");
    enter("nameModel", "Display");
    enter("group", "Core");
    enter("contextWindow", "4096");
    enter("maxInput", "3000");
    enter("maxOutput", "2048");
    enter("priceInput", "0");
    enter("priceOutput", "-1");
    save();
    expect(field("priceOutput")).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("badRate");
    expect(onSave).not.toHaveBeenCalled();
    enter("priceOutput", ".5");
    expect(screen.queryByRole("alert")).toBeNull();
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const data = onSave.mock.calls[0]![0];
    expect(data).toMatchObject({
      op: "add", profileId: "current", models: [{
        id: "new-model", source: "manual", dirty: true, name: "Display", group: "Core",
        contextWindow: 4096, maxInput: 3000, maxOutput: 2048, priceInput: 0, priceOutput: 0.5,
      }],
    });
    expect(data.op === "add" && data.models[0]).not.toHaveProperty("priceCachedInput");
  });

  it("主动匹配后保留等待期间手改的数值，带入模态、思考级别和对应映射", async () => {
    const match = deferred<ModelInfo>();
    const onMatch = vi.fn(() => match.promise);
    const onSave = vi.fn(defaults.onSave);
    render(<ModelEditorDialog {...defaults} onMatch={onMatch} onSave={onSave} />);
    enter("id", "beta");
    expect(onMatch).not.toHaveBeenCalled();
    fireEvent.click(button("smart"));
    expect(onMatch).toHaveBeenCalledWith("beta");
    enter("priceInput", "0");
    enter("maxInput", "1234");
    await act(async () => match.resolve({
      id: "beta", source: "preset", contextWindow: 8192, maxInput: 5000, maxOutput: 2400,
      priceInput: 4, priceCachedInput: 1, priceOutput: 10, inputModalities: ["text", "image", "document"],
      capabilities: ["tools", "reasoning", "structuredOutput", "systemMessage"], reasoningEfforts: ["low", "deep"],
      reasoningParamMap: { deep: "high" },
    }));
    expect(screen.getByText("matched")).toBeVisible();
    expect(field("contextWindow")).toHaveValue("8192");
    expect(field("maxInput")).toHaveValue("1234");
    expect(field("priceInput")).toHaveValue("0");
    expect(field("priceCachedInput")).toHaveValue("1");
    fireEvent.click(tab("capabilities"));
    expect(within(screen.getByRole("group", { name: "inputs" })).getByRole("button", { name: "image" }))
      .toHaveAttribute("aria-pressed", "true");
    fireEvent.click(tab("thinking"));
    expect(screen.getByDisplayValue("high")).toBeVisible();
    save();
    await waitFor(() => expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      models: [{ id: "beta", priceOutput: 10, priceInput: 0, reasoningParamMap: { deep: "high" } }],
    }));
  });

  it("忽略旧模型及重置前的迟到匹配，匹配失败不回显异常，可继续手工填写", async () => {
    const old = deferred<ModelInfo>();
    const second = deferred<ModelInfo>();
    const onMatch = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(second.promise)
      .mockRejectedValueOnce(new Error("sensitive-value")).mockResolvedValueOnce(null);
    render(<ModelEditorDialog {...defaults} onMatch={onMatch} />);
    enter("id", "first");
    fireEvent.click(button("smart"));
    enter("id", "second");
    fireEvent.click(button("smart"));
    await act(async () => old.resolve({ ...item, id: "first" }));
    expect(field("contextWindow")).toHaveValue("");
    fireEvent.click(button("reset"));
    await act(async () => second.resolve({ ...item, id: "second" }));
    expect(field("id")).toHaveValue("");
    expect(field("contextWindow")).toHaveValue("");
    enter("id", "third");
    fireEvent.click(button("smart"));
    expect(await screen.findByText("matchFail")).toBeVisible();
    expect(document.body).not.toHaveTextContent("sensitive-value");
    fireEvent.click(button("smart"));
    expect(await screen.findByText("noMatch")).toBeVisible();
    expect(field("id")).toHaveValue("third");
  });

  it("切页保留尚未添加的级别，重置清空局部输入和勾选，重新编辑后提交各组设置", async () => {
    const onSave = vi.fn(defaults.onSave);
    render(<ModelEditorDialog {...defaults} onSave={onSave} />);
    const toggle = (group: string, name: string) =>
      fireEvent.click(within(screen.getByRole("group", { name: group })).getByRole("button", { name }));
    function configure() {
      fireEvent.click(tab("capabilities"));
      toggle("inputs", "video");
      toggle("native", "search");
      fireEvent.click(tab("thinking"));
      fireEvent.click(button("enableReasoning"));
    }
    configure();
    enter("customLevel", "pending");
    fireEvent.click(tab("identity"));
    fireEvent.click(tab("thinking"));
    expect(field("customLevel")).toHaveValue("pending");
    fireEvent.click(button("reset"));
    expect(field("id")).toHaveFocus();
    enter("id", "new");
    configure();
    expect(field("customLevel")).toHaveValue("");
    enter("customLevel", "deep");
    fireEvent.keyDown(field("customLevel"), { key: "Enter" });
    fireEvent.click(button("remLevel low"));
    enter("map deep", "high");
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0]![0]).toMatchObject({
      op: "add", models: [{
        id: "new", inputModalities: ["text", "video"], video: true, pdf: false,
        nativeCapabilities: ["webSearch"], webSearch: true, reasoning: true,
        reasoningEfforts: ["high", "max", "deep"], reasoningParamMap: { deep: "high" },
      }],
    });
  });

  it("跨页提交错误参数时只有一次播报，定位到原输入，修正后只提交本模型参数", async () => {
    const onSave = vi.fn(defaults.onSave);
    render(<ModelEditorDialog {...defaults} context={edit} onSave={onSave} />);
    fireEvent.click(tab("params"));
    enter("custom", "{broken");
    fireEvent.click(tab("identity"));
    save();
    expect(field("custom")).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("invalidJson");
    expect(screen.queryByRole("status")).toBeNull();
    enter("custom", '{"headers":{"token":"private-data"}}');
    save();
    expect(screen.getByRole("alert")).toHaveTextContent("unsafe");
    expect(screen.getByRole("alert")).not.toHaveTextContent("private-data");
    expect(onSave).not.toHaveBeenCalled();
    enter("custom", '{"temperature":0}');
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0]![0]).toEqual({
      op: "edit", profileId: "current", modelId: "alpha",
      changes: { customParameters: { temperature: 0 } }, expected: { customParameters: null },
    });
  });

  it("编辑时锁定 ID，重置恢复原表单，无修改关闭不写入", async () => {
    const onSave = vi.fn(defaults.onSave);
    const onClose = vi.fn();
    const pending = deferred<ModelInfo>();
    render(<ModelEditorDialog {...defaults} context={edit} onMatch={() => pending.promise} onSave={onSave} onClose={onClose} />);
    expect(field("id")).toHaveAttribute("readonly");
    expect(field("nameModel")).toHaveFocus();
    expect(screen.getByText("fetched")).toBeVisible();
    enter("nameModel", "New label");
    await act(async () => pending.resolve({ ...item, name: "Updated preset", priceInput: 77 }));
    expect(field("nameModel")).toHaveValue("New label");
    expect(field("priceInput")).toHaveValue("2");
    fireEvent.click(tab("capabilities"));
    fireEvent.click(button("reset"));
    expect(field("nameModel")).toHaveValue("Alpha");
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSave).not.toHaveBeenCalled();
  });

  it("编辑时仅显式恢复预设的表单需等待参照，避免短暂缺省值被当作预设写回", async () => {
    const onSave = vi.fn(defaults.onSave);
    const pending = deferred<ModelInfo>();
    const model: ModelInfo = { ...item, inputModalities: ["text", "video"] };
    const context = { ...edit, model, profile: { ...profile, models: [model] } };
    render(<ModelEditorDialog {...defaults} context={context} onSave={onSave} onMatch={() => pending.promise} />);
    enter("group", "team");
    expect(button("save")).toBeEnabled();
    fireEvent.click(tab("capabilities"));
    fireEvent.click(screen.getAllByRole("button", { name: "follow" })[0]!);
    expect(button("load")).toBeDisabled();
    fireEvent.keyDown(tab("capabilities"), { key: "Enter", ctrlKey: true });
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => pending.resolve({ id: item.id, source: "preset", inputModalities: ["text", "image"] }));
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0]![0]).toMatchObject({
      op: "edit", changes: { group: "team", inputModalities: ["text", "image"] },
    });
  });

  it("恢复预设失败保留原有能力并可重试，确认无匹配才恢复缺省值", async () => {
    const pending = deferred<ModelInfo | null>();
    const onMatch = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(null);
    const onSave = vi.fn(defaults.onSave);
    const model: ModelInfo = { ...item, inputModalities: ["text", "video"] };
    const context = { ...edit, model, profile: { ...profile, models: [model] } };
    render(<ModelEditorDialog {...defaults} context={context} onSave={onSave} onMatch={onMatch} />);
    fireEvent.click(tab("capabilities"));
    const restore = () => fireEvent.click(screen.getAllByRole("button", { name: "follow" })[0]!);
    const video = within(screen.getByRole("group", { name: "inputs" })).getByRole("button", { name: "video" });
    restore();
    await act(async () => pending.reject(new Error("private-data")));
    expect(screen.getByRole("alert")).toHaveTextContent("matchFail");
    expect(screen.getByRole("alert")).not.toHaveTextContent("private-data");
    expect(video).toHaveAttribute("aria-pressed", "true");
    expect(button("save")).toBeEnabled();
    restore();
    await waitFor(() => expect(video).toHaveAttribute("aria-pressed", "false"));
    expect(onMatch).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0]![0]).toMatchObject({ op: "edit", changes: { inputModalities: null } });
  });

  it("等待预设期间同组手动更改立即取代恢复请求，不再等待且不被后到的匹配覆盖", async () => {
    const pending = deferred<ModelInfo>();
    const onSave = vi.fn(defaults.onSave);
    const model: ModelInfo = { ...item, inputModalities: ["text", "video"] };
    const context = { ...edit, model, profile: { ...profile, models: [model] } };
    render(<ModelEditorDialog {...defaults} context={context} onSave={onSave} onMatch={() => pending.promise} />);
    fireEvent.click(tab("capabilities"));
    fireEvent.click(screen.getAllByRole("button", { name: "follow" })[0]!);
    const inputs = within(screen.getByRole("group", { name: "inputs" }));
    fireEvent.click(inputs.getByRole("button", { name: "audio" }));
    expect(button("save")).toBeEnabled();
    await act(async () => pending.resolve({ id: item.id, source: "preset", inputModalities: ["text", "image"] }));
    expect(inputs.getByRole("button", { name: "image" })).toHaveAttribute("aria-pressed", "false");
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave.mock.calls[0]![0]).toMatchObject({
      op: "edit", changes: { inputModalities: ["text", "video", "audio"] },
    });
  });

  it("方向键、首尾键与跨页校验保持焦点，输入法合成时不提交，失败保留编辑并防止重复", async () => {
    const pending = deferred<void>();
    const onSave = vi.fn(defaults.onSave).mockReturnValueOnce(pending.promise);
    const onClose = vi.fn();
    render(<ModelEditorDialog {...defaults} context={edit} onSave={onSave} onClose={onClose} />);
    enter("maxInput", "9000");
    fireEvent.keyDown(tab("identity"), { key: "ArrowRight" });
    expect(tab("capabilities")).toHaveFocus();
    fireEvent.keyDown(tab("capabilities"), { key: "End" });
    expect(tab("params")).toHaveFocus();
    fireEvent.keyDown(tab("params"), { key: "Home" });
    fireEvent.keyDown(tab("identity"), { key: "ArrowLeft" });
    expect(tab("params")).toHaveFocus();
    save();
    expect(field("maxInput")).toHaveFocus();
    expect(field("maxInput")).toHaveAttribute("aria-describedby", "model-editor-error");
    expect(screen.getByRole("alert")).toHaveTextContent("tooLarge");
    enter("maxInput", "8000");
    fireEvent.keyDown(field("maxInput"), { key: "Enter", ctrlKey: true, isComposing: true });
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.keyDown(field("maxInput"), { key: "Enter", ctrlKey: true });
    expect(button("saving")).toBeDisabled();
    expect(button("reset")).toBeDisabled();
    expect(field("maxInput")).toBeDisabled();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(button("saving"));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => pending.reject(new Error("sensitive-error")));
    expect(screen.getByRole("alert")).toHaveTextContent("saveFail");
    expect(document.body).not.toHaveTextContent("sensitive-error");
    expect(field("maxInput")).toHaveValue("8000");
    expect(button("save")).toHaveFocus();
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({
      op: "edit", profileId: profile.id, modelId: "alpha", changes: { maxInput: 8000 },
    }));
  });

  it("切换目标时旧保存完成不能关闭新弹窗，失焦返回准确触发按钮", async () => {
    const pending = deferred<void>();
    const onClose = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(false);
      const [adding, setAdding] = useState(false);
      return <>
        <button type="button" onClick={() => setOpen(true)}>open</button>
        <button type="button" data-testid="retarget" onClick={() => setAdding(true)}>switch</button>
        {open && <ModelEditorDialog {...defaults} context={adding ? add : edit}
          returnFocus={document.querySelector("button")!} onSave={() => pending.promise}
          onClose={() => { onClose(); setOpen(false); }} />}
      </>;
    }
    render(<Harness />);
    const opener = button("open");
    fireEvent.click(opener);
    enter("nameModel", "changed");
    save();
    fireEvent.click(screen.getByTestId("retarget"));
    await act(async () => pending.resolve());
    expect(screen.getByRole("dialog", { name: "add" })).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(opener).toHaveFocus());
    expect(onClose).toHaveBeenCalledOnce();
  });
});
