// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessSettings, ModelConnectionResult, ModelInfo } from "../../../../shared/ipc";
import { ModelsPanel } from "./ModelsPanel";
import { useProviderEditor } from "./useProviderKeyDraft";

afterEach(cleanup);

function t(key: string): string {
  if (key === "settings.models.rates.editorLabel") {
    return "settings.models.rates.editorLabel:{model}";
  }
  const copy: Record<string, string> = {
    "settings.models.rates.summarySet": "单价 {input} / {cached} / {output} · 每百万 token",
    "settings.models.rates.summaryTitle": "每百万 token：输入 {input}，缓存读取 {cached}，输出 {output}",
    "settings.models.rates.summaryUnset": "未设置单价",
    "settings.models.test.successDetail": "settings.models.test.successDetail:{model}:{ms}",
  };
  return (copy[key] ?? key)
    .replace("{input}", "4")
    .replace("{cached}", "0")
    .replace("{output}", "10")
    .replace("{model}", "{model}")
    .replace("{ms}", "286");
}

const baseSettings = {
  profiles: [
    {
      id: "p1",
      name: "智谱开放平台",
      kind: "openai",
      apiKey: "current-complete-key",
      baseURL: "https://open.bigmodel.cn/api/paas/v4",
      enabled: true,
      models: [{ id: "glm-4.6", name: "glm-4.6", source: "preset" }],
    },
  ],
  activeProfileId: "p1",
  activeModel: "glm-4.6",
  workspaceRoot: "",
  permissionMode: "ask",
} as unknown as HarnessSettings;

function renderPanel(extra: Partial<Parameters<typeof ModelsPanel>[0]> = {}) {
  return render(
    <ModelsPanel t={t} settings={baseSettings} onPatchSettings={() => {}} {...extra} />,
  );
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function g03Settings(models: ModelInfo[]): HarnessSettings {
  return {
    ...baseSettings,
    profiles: [{
      ...baseSettings.profiles[0]!,
      models,
    }],
  };
}

function targetButton(modelId: string): HTMLButtonElement {
  const group = screen.getByRole("group", { name: "settings.models.test.model" });
  const button = within(group).getAllByRole("button").find((item) => item.getAttribute("title") === modelId);
  expect(button, `缺少测试目标 ${modelId}`).toBeTruthy();
  return button as HTMLButtonElement;
}

function rateButton(modelId: string): HTMLButtonElement {
  const button = screen.getAllByRole("button", { name: /settings\.models\.rates\.edit/ })
    .find((item) => item.getAttribute("title") === `settings.models.rates.editorLabel:${modelId}`);
  expect(button, `缺少单价入口 ${modelId}`).toBeTruthy();
  return button as HTMLButtonElement;
}

async function expectModelAndLatency(modelId: string): Promise<void> {
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(modelId));
  expect(screen.getByRole("status")).toHaveTextContent("286");
}

function connectionTitle(code: string): string {
  const keyByCode: Record<string, string> = {
    modelNotFound: "settings.models.test.model.title",
    noProfile: "settings.models.test.missingModel.title",
    noModel: "settings.models.test.missingModel.title",
    noKey: "settings.models.test.missingKey.title",
    noUrl: "settings.models.test.missingUrl.title",
    unknown: "settings.models.test.generic.title",
  };
  return keyByCode[code] ?? `settings.models.test.${code}.title`;
}

describe("ModelsPanel G-03a", () => {
  it("narrow layout stacks a bounded wrapping provider row above full-width details", () => {
    const profiles = Array.from({ length: 12 }, (_, index) => ({
      ...baseSettings.profiles[0]!,
      id: `provider-${index}`,
      name: `Provider ${index} with a long name`,
    }));
    const { container } = renderPanel({
      settings: { ...baseSettings, profiles, activeProfileId: profiles[0]!.id },
      onSetApiKey: vi.fn(),
    });
    const panel = container.querySelector("[data-testid='models-panel']");
    const providers = container.querySelector("[data-testid='model-provider-column']");
    const providerList = container.querySelector("[data-testid='model-provider-list']");
    const details = container.querySelector("[data-testid='model-provider-details']");

    expect(panel).toHaveClass("max-[1050px]:flex-col", "max-[1050px]:min-h-0");
    expect(providers).toHaveClass(
      "max-[1050px]:w-full",
      "max-[1050px]:max-h-48",
      "max-[1050px]:flex-wrap",
      "max-[1050px]:overflow-y-auto",
      "max-[1050px]:border-r-0",
      "max-[1050px]:border-b",
    );
    expect(providerList).toHaveClass("flex-col", "overflow-y-auto", "max-[1050px]:flex-row", "max-[1050px]:flex-wrap", "max-[1050px]:max-h-32");
    expect(details).toHaveClass("w-full", "min-w-0", "max-[600px]:p-3");
    expect(screen.getByRole("button", { name: /Provider 0 with a long name/ })).toHaveClass("shrink-0", "w-full", "min-w-0", "max-w-full", "max-[1050px]:w-auto");
  });

  it("narrow provider fields use 90px then 80px labels and shrinkable full-width controls", () => {
    renderPanel({ onSetApiKey: vi.fn() });
    for (const label of ["settings.models.name", "settings.models.baseURL", "settings.models.apiFormat", "settings.models.apiKey"]) {
      expect(screen.getByText(label).parentElement).toHaveClass(
        "grid",
        "min-w-0",
        "grid-cols-[7rem_minmax(0,1fr)]",
        "max-[1050px]:grid-cols-[90px_minmax(0,1fr)]",
        "max-[1050px]:gap-2",
        "max-[600px]:grid-cols-[80px_minmax(0,1fr)]",
      );
    }
    expect(screen.getByLabelText("settings.models.name")).toHaveClass("w-full", "min-w-0");
    expect(screen.getByLabelText("settings.models.baseURL")).toHaveClass("w-full", "min-w-0");
    expect(screen.getByLabelText("settings.models.apiKey")).toHaveClass("w-full", "min-w-0");
    expect(screen.getByLabelText("settings.models.apiKey").parentElement).toHaveClass("min-w-0");
    expect(screen.getByRole("button", { name: "settings.models.save" })).toHaveClass("shrink-0");
  });

  it("shared API format selector stays full-width and selectable in the narrow field row", () => {
    const onPatchSettings = vi.fn();
    renderPanel({ onPatchSettings });
    const trigger = screen.getByRole("button", { name: "settings.models.apiFormat" });
    expect(trigger).toHaveClass("w-full", "min-w-0");
    expect(trigger.parentElement).toHaveClass("min-w-0");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Responses (/responses)" }));
    expect(onPatchSettings.mock.calls[0]![0].providerProfiles.updates).toEqual([
      { id: "p1", changes: { apiFormat: "responses" } },
    ]);
  });

  it("测试连接与费用提示可见，测试对象用直接按钮且独立于当前模型", () => {
    const second: ModelInfo = { id: "model-b", name: "Model B", source: "manual" };
    const settings = g03Settings([baseSettings.profiles[0]!.models[0]!, second]);
    renderPanel({ settings, onTestConnection: vi.fn(async () => ({ ok: true as const, modelId: "model-b", latencyMs: 7 })) });

    expect(screen.getByText("settings.models.test.notice")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "settings.models.test.model" })).toBeNull();
    expect(targetButton(second.id)).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(targetButton(second.id));
    expect(targetButton(second.id)).toHaveAttribute("aria-pressed", "true");
    expect(targetButton(settings.profiles[0]!.models[0]!.id)).toHaveAttribute("aria-pressed", "false");
  });

  it("点击模型名称仍只切换当前会话模型，不打开单价编辑", () => {
    const onPatchSettings = vi.fn();
    const second: ModelInfo = { id: "model-b", name: "Model B", source: "manual" };
    renderPanel({ settings: g03Settings([baseSettings.profiles[0]!.models[0]!, second]), onPatchSettings });

    fireEvent.click(screen.getByRole("button", { name: "Model B" }));
    expect(onPatchSettings).toHaveBeenCalledWith({ activeProfileId: "p1", activeModel: "model-b" });
    expect(screen.queryByRole("dialog", { name: "settings.models.rates.title" })).toBeNull();
  });

  it("每个模型有独立的单价入口与完整金额摘要，零价不显示为未设置", () => {
    const priced: ModelInfo = {
      id: "model-a", name: "Model A", source: "manual",
      priceInput: 4, priceCachedInput: 0, priceOutput: 10,
    };
    const unset: ModelInfo = { id: "model-b", name: "Model B", source: "manual" };
    renderPanel({ settings: g03Settings([priced, unset]), onSaveModelRates: vi.fn(async () => {}) });

    expect(rateButton("model-a").getAttribute("title")).toBe("settings.models.rates.editorLabel:model-a");
    expect(rateButton("model-b").getAttribute("title")).toBe("settings.models.rates.editorLabel:model-b");
    expect(screen.getByText("单价 4 / 0 / 10 · 每百万 token")).toBeInTheDocument();
    expect(screen.getByTitle("每百万 token：输入 4，缓存读取 0，输出 10")).toBeInTheDocument();
    expect(screen.getByText("未设置单价")).toBeInTheDocument();
  });

  it("单价编辑只保存当前模型，不改当前会话模型", async () => {
    const onSaveModelRates = vi.fn(async () => {});
    const onPatchSettings = vi.fn();
    const models: ModelInfo[] = [
      { id: "model-a", name: "Model A", source: "manual", priceInput: 4 },
      { id: "model-b", name: "Model B", source: "manual" },
    ];
    renderPanel({ settings: g03Settings(models), onSaveModelRates, onPatchSettings });
    fireEvent.click(rateButton("model-b"));
    const dialog = screen.getByRole("dialog", { name: "settings.models.rates.title" });
    fireEvent.change(within(dialog).getByLabelText("settings.models.rates.input"), { target: { value: "2.5" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "settings.models.save" }));

    await waitFor(() => expect(onSaveModelRates).toHaveBeenCalledExactlyOnceWith("p1", "model-b", { priceInput: 2.5 }));
    expect(onPatchSettings).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Model A" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "settings.models.rates.title" })).toBeNull();
  });

  it("切换供应商后不保留上一供应商的未提交名称与地址草稿", () => {
    const settings: HarnessSettings = {
      ...baseSettings,
      profiles: [
        baseSettings.profiles[0]!,
        { ...baseSettings.profiles[0]!, id: "p2", name: "Provider B", models: [] },
      ],
    };
    renderPanel({ settings });
    fireEvent.change(screen.getByLabelText("settings.models.name"), { target: { value: "Unsaved A" } });
    fireEvent.change(screen.getByLabelText("settings.models.baseURL"), { target: { value: "https://unsaved.invalid" } });
    fireEvent.click(screen.getByRole("button", { name: /Provider B/ }));

    expect(screen.getByLabelText("settings.models.name")).toHaveValue("Provider B");
    expect(screen.getByLabelText("settings.models.baseURL")).toHaveValue(baseSettings.profiles[0]!.baseURL);
  });

  it("从第二个模型的单价入口按下 Esc 后，焦点回到该入口而不是第一个", async () => {
    const models: ModelInfo[] = [
      { id: "model-a", name: "Model A", source: "manual" },
      { id: "model-b", name: "Model B", source: "manual" },
    ];
    renderPanel({ settings: g03Settings(models), onSaveModelRates: vi.fn(async () => {}) });
    const opener = rateButton("model-b");
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole("dialog", { name: "settings.models.rates.title" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "settings.models.rates.title" })).toBeNull());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("测试连接请求期间锁定拉取、手动添加与单价编辑入口", () => {
    const pending = deferred<ModelConnectionResult>();
    renderPanel({
      onTestConnection: vi.fn(() => pending.promise),
      onFetchModels: vi.fn(async () => []),
      onSaveModelRates: vi.fn(async () => {}),
    });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.test" }));

    expect(screen.getByRole("button", { name: "settings.models.fetch" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "settings.models.addModel" })).toBeDisabled();
    expect(rateButton(baseSettings.profiles[0]!.models[0]!.id)).toBeDisabled();
  });

  it("测试连接只调用一次所选目标，成功显示返回模型与耗时，不改变会话模型", async () => {
    const onTestConnection = vi.fn(async () => ({ ok: true as const, modelId: "model-b", latencyMs: 286 }));
    const onPatchSettings = vi.fn();
    const second: ModelInfo = { id: "model-b", name: "Model B", source: "manual" };
    renderPanel({
      settings: g03Settings([baseSettings.profiles[0]!.models[0]!, second]),
      onTestConnection,
      onPatchSettings,
    });
    fireEvent.click(targetButton("model-b"));
    fireEvent.click(screen.getByRole("button", { name: "settings.models.test" }));

    await waitFor(() => expect(onTestConnection).toHaveBeenCalledExactlyOnceWith("p1", "model-b"));
    expect(await screen.findByRole("status")).toHaveTextContent("settings.models.test.success");
    await expectModelAndLatency("model-b");
    expect(onPatchSettings).not.toHaveBeenCalled();
  });

  it.each<[ModelConnectionResult, string, string]>([
    [{ ok: false, code: "auth" }, "settings.models.test.auth.title", "settings.models.test.auth.detail"],
    [{ ok: false, code: "unreachable" }, "settings.models.test.unreachable.title", "settings.models.test.unreachable.detail"],
    [{ ok: false, code: "modelNotFound" }, "settings.models.test.model.title", "settings.models.test.model.detail"],
    [{ ok: false, code: "format" }, "settings.models.test.format.title", "settings.models.test.format.detail"],
    [{ ok: false, code: "timeout" }, "settings.models.test.timeout.title", "settings.models.test.timeout.detail"],
    [{ ok: false, code: "noProfile" }, "settings.models.test.missingModel.title", "settings.models.test.missingModel.detail"],
    [{ ok: false, code: "noKey" }, "settings.models.test.missingKey.title", "settings.models.test.missingKey.detail"],
    [{ ok: false, code: "noUrl" }, "settings.models.test.missingUrl.title", "settings.models.test.missingUrl.detail"],
    [{ ok: false, code: "noModel" }, "settings.models.test.missingModel.title", "settings.models.test.missingModel.detail"],
    [{ ok: false, code: "unsupported" }, "settings.models.test.unsupported.title", "settings.models.test.unsupported.detail"],
    [{ ok: false, code: "unknown" }, "settings.models.test.generic.title", "settings.models.test.generic.detail"],
  ])("连接失败 %j 显示可读原因且不泄露异常内容", async (result, title, detail) => {
    renderPanel({ onTestConnection: vi.fn(async () => result) });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.test" }));
    const alert = await screen.findByRole("alert");

    expect(alert).toHaveTextContent(title);
    expect(alert).toHaveTextContent(detail);
    expect(connectionTitle(result.ok ? "unknown" : result.code)).toBe(title);
    expect(alert).not.toHaveTextContent("current-complete-key");
  });

  it("测试异常只显示通用本地化失败，不显示密钥或原始错误", async () => {
    renderPanel({ onTestConnection: vi.fn(async () => { throw new Error("secret=current-complete-key endpoint failed"); }) });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.test" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("settings.models.test.generic.title");
    expect(alert).not.toHaveTextContent("current-complete-key");
    expect(alert).not.toHaveTextContent("secret=");
    expect(screen.getByRole("button", { name: "settings.models.test" })).toBeEnabled();
  });

  it("请求期间显示进度并阻止重复点击，回执不抢走已移走的焦点", async () => {
    const pending = deferred<ModelConnectionResult>();
    const onTestConnection = vi.fn(() => pending.promise);
    renderPanel({ onTestConnection });
    const test = screen.getByRole("button", { name: "settings.models.test" });
    fireEvent.click(test);

    expect(test).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("settings.models.test.pending");
    expect(targetButton(baseSettings.profiles[0]!.models[0]!.id)).toBeDisabled();
    const elsewhere = screen.getByLabelText("settings.models.name");
    elsewhere.focus();
    expect(elsewhere).toHaveFocus();

    await act(async () => pending.resolve({ ok: true, modelId: "model-a", latencyMs: 12 }));
    expect(screen.getByRole("status")).toHaveTextContent("settings.models.test.success");
    expect(elsewhere).toHaveFocus();
    expect(onTestConnection).toHaveBeenCalledTimes(1);
  });

  it("拉取模型只显示拉取进度，结束后可以单独测试", async () => {
    const pending = deferred<ModelInfo[]>();
    const onTestConnection = vi.fn(async () => ({ ok: true as const, modelId: "model", latencyMs: 50 }));
    renderPanel({ onFetchModels: () => pending.promise, onTestConnection });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.fetch" }));
    expect(screen.getByRole("status")).toHaveTextContent("settings.models.fetching");
    expect(screen.getByRole("button", { name: "settings.models.test" })).toBeDisabled();
    expect(screen.queryByText("settings.models.test.pending")).toBeNull();
    expect(onTestConnection).not.toHaveBeenCalled();
    const providers = screen.getByTestId("model-provider-list");
    fireEvent.click(within(providers).getAllByRole("button")[0]!);
    expect(screen.getByRole("button", { name: "settings.models.fetch" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "settings.models.test" })).toBeDisabled();
    await act(async () => pending.resolve([]));
    fireEvent.click(screen.getByRole("button", { name: "settings.models.test" }));
    expect(await screen.findByText("settings.models.test.success")).toBeTruthy();
    expect(screen.queryByText("settings.models.fetch.noNew")).toBeNull();
  });

  it("未保存密钥和保存过程中不发送请求，保存失败可修改和重试", async () => {
    const save = deferred<void>();
    const retry = deferred<void>();
    const onSetApiKey = vi.fn().mockReturnValueOnce(save.promise).mockReturnValueOnce(retry.promise);
    const onTestConnection = vi.fn();
    const onFetchModels = vi.fn();
    renderPanel({ onSetApiKey, onTestConnection, onFetchModels });
    const input = screen.getByLabelText("settings.models.apiKey");
    const test = screen.getByRole("button", { name: "settings.models.test" });
    const fetch = screen.getByRole("button", { name: "settings.models.fetch" });
    const button = screen.getByRole("button", { name: "settings.models.save" });
    fireEvent.change(input, { target: { value: "new-key" } });
    expect(screen.getByText("settings.models.key.unsaved")).toBeTruthy();
    expect(test).toBeDisabled();
    expect(fetch).toBeDisabled();
    fireEvent.click(test);
    fireEvent.click(fetch);
    expect(onTestConnection).not.toHaveBeenCalled();
    expect(onFetchModels).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(input).toBeDisabled();
    expect(test).toBeDisabled();
    expect(fetch).toBeDisabled();
    await act(async () => save.reject(new Error("sensitive-detail")));
    expect(screen.getByRole("alert")).toHaveTextContent("settings.models.key.failed");
    expect(screen.getByRole("alert")).not.toHaveTextContent("sensitive-detail");
    expect(input).toHaveValue("new-key");
    expect(test).toBeDisabled();
    expect(fetch).toBeDisabled();
    fireEvent.change(input, { target: { value: "replacement" } });
    expect(screen.queryByRole("alert")).toBeNull();
    button.focus();
    fireEvent.click(button);
    expect(onSetApiKey).toHaveBeenLastCalledWith("p1", "replacement");
    await act(async () => retry.resolve());
    expect(test).toHaveFocus();
    expect(test).toBeEnabled();
    expect(fetch).toBeEnabled();
  });

  it("保存完成不会从用户的新输入位置抢走焦点", async () => {
    const save = deferred<void>();
    renderPanel({ onSetApiKey: () => save.promise, onTestConnection: vi.fn() });
    fireEvent.change(screen.getByLabelText("settings.models.apiKey"), { target: { value: "changed" } });
    const button = screen.getByRole("button", { name: "settings.models.save" });
    button.focus();
    fireEvent.click(button);
    const name = screen.getByLabelText("settings.models.name");
    name.focus();
    await act(async () => save.resolve());
    expect(name).toHaveFocus();
  });

  it("清空密钥也需保存，恢复原值解除限制，迟到的保存失败不影响另一供应商", async () => {
    const pending = deferred<void>();
    const settings = { ...baseSettings, profiles: [
      baseSettings.profiles[0]!, { ...baseSettings.profiles[0]!, id: "p2", name: "Provider B", apiKey: "b-key" },
    ] };
    renderPanel({ settings, onSetApiKey: () => pending.promise, onTestConnection: vi.fn(), onFetchModels: vi.fn() });
    const input = screen.getByLabelText("settings.models.apiKey");
    const test = screen.getByRole("button", { name: "settings.models.test" });
    fireEvent.change(input, { target: { value: "" } });
    expect(test).toBeDisabled();
    fireEvent.change(input, { target: { value: settings.profiles[0]!.apiKey } });
    expect(test).toBeEnabled();
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.save" }));
    fireEvent.click(screen.getByRole("button", { name: /Provider B/ }));
    await act(async () => pending.reject(new Error("late")));
    expect(screen.getByLabelText("settings.models.apiKey")).toHaveValue("b-key");
    expect(screen.getByRole("button", { name: "settings.models.test" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("宿主确认删除后，同编号的新供应商不会继承旧草稿或迟到的保存失败", async () => {
    const pending = deferred<void>();
    const props = { t, onPatchSettings: vi.fn(), onSetApiKey: () => pending.promise, onTestConnection: vi.fn() };
    const { rerender } = renderPanel(props);
    const input = () => screen.getByLabelText("settings.models.apiKey");
    fireEvent.change(input(), { target: { value: "draft-old" } });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.save" }));
    rerender(<ModelsPanel {...props} settings={{ ...baseSettings, profiles: [] }} />);
    expect(screen.queryByLabelText("settings.models.apiKey")).toBeNull();
    rerender(<ModelsPanel {...props} settings={baseSettings} />);
    expect(input()).toHaveValue(baseSettings.profiles[0]!.apiKey);
    expect(input()).toBeEnabled();
    fireEvent.change(input(), { target: { value: "draft-new" } });
    await act(async () => pending.reject(new Error("late")));
    expect(input()).toHaveValue("draft-new");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("拉取模型失败显示通用本地化提示，不暴露宿主错误且允许重试", async () => {
    const onFetchModels = vi.fn()
      .mockRejectedValueOnce(new Error("secret=current-complete-key upstream details"))
      .mockResolvedValueOnce([]);
    renderPanel({ onFetchModels });
    const fetch = screen.getByRole("button", { name: "settings.models.fetch" });
    fireEvent.click(fetch);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("settings.models.fetch.failed");
    expect(alert).toHaveTextContent("settings.models.fetch.failedDetail");
    expect(alert).not.toHaveTextContent("current-complete-key");
    expect(alert).not.toHaveTextContent("upstream details");
    expect(fetch).toBeEnabled();
    fireEvent.click(fetch);
    await waitFor(() => expect(onFetchModels).toHaveBeenCalledTimes(2));
    expect(screen.getByText("settings.models.fetch.noNew")).toBeInTheDocument();
  });

  it("供应商 A 的拉取结果迟到后不会打开导入或污染供应商 B 的结果", async () => {
    const pending = deferred<ModelInfo[]>();
    const onFetchModels = vi.fn()
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce([{ id: "model-b-new", name: "Model B new", source: "fetch" }]);
    const settings: HarnessSettings = {
      ...baseSettings,
      profiles: [
        baseSettings.profiles[0]!,
        { ...baseSettings.profiles[0]!, id: "p2", name: "Provider B", models: [] },
      ],
    };
    renderPanel({ settings, onFetchModels });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.fetch" }));
    fireEvent.click(screen.getByRole("button", { name: /Provider B/ }));
    expect(screen.getByRole("button", { name: "settings.models.fetch" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "settings.models.fetch" }));
    expect(await screen.findByRole("dialog", { name: "settings.models.editor.import" })).toHaveTextContent("model-b-new");

    await act(async () => pending.resolve([{ id: "model-a-stale", name: "Model A stale", source: "fetch" }]));
    expect(screen.getByRole("dialog", { name: "settings.models.editor.import" })).toHaveTextContent("model-b-new");
    expect(screen.getByRole("dialog", { name: "settings.models.editor.import" })).not.toHaveTextContent("model-a-stale");
    expect(screen.queryByText("settings.models.fetch.failed")).toBeNull();
    expect(screen.queryByText("settings.models.fetch.noNew")).toBeNull();
  });

  it("切换供应商后忽略旧拉取失败，旧空结果也不会覆盖新供应商待导入列表", async () => {
    const failed = deferred<ModelInfo[]>();
    const empty = deferred<ModelInfo[]>();
    const onFetchModels = vi.fn()
      .mockImplementationOnce(() => failed.promise)
      .mockImplementationOnce(() => empty.promise);
    const settings: HarnessSettings = {
      ...baseSettings,
      profiles: [
        baseSettings.profiles[0]!,
        { ...baseSettings.profiles[0]!, id: "p2", name: "Provider B", models: [] },
      ],
    };
    renderPanel({ settings, onFetchModels });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.fetch" }));
    fireEvent.click(screen.getByRole("button", { name: /Provider B/ }));
    fireEvent.click(screen.getByRole("button", { name: "settings.models.fetch" }));
    await act(async () => failed.reject(new Error("secret=current-complete-key stale failure")));
    expect(screen.queryByText("settings.models.fetch.failed")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /智谱开放平台/ }));
    await act(async () => empty.resolve([]));
    expect(screen.queryByRole("dialog", { name: "settings.models.editor.import" })).toBeNull();
    expect(screen.queryByText("settings.models.fetch.noNew")).toBeNull();
    expect(screen.getByRole("button", { name: "settings.models.fetch" })).toBeEnabled();
  });

  it("切换测试模型会清除 A 的成功回执", async () => {
    const onTestConnection = vi.fn<() => Promise<ModelConnectionResult>>()
      .mockResolvedValueOnce({ ok: true, modelId: "model-a", latencyMs: 10 });
    const models: ModelInfo[] = [
      { id: "model-a", name: "Model A", source: "manual" },
      { id: "model-b", name: "Model B", source: "manual" },
    ];
    renderPanel({ settings: g03Settings(models), onTestConnection });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.test" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("model-a"));
    fireEvent.click(targetButton("model-b"));
    expect(screen.queryByText("settings.models.test.success")).toBeNull();
  });

  it("目标 B 的迟到成功显示 B 且不抢走已移走的焦点", async () => {
    const pending = deferred<ModelConnectionResult>();
    const onTestConnection = vi.fn<() => Promise<ModelConnectionResult>>()
      .mockResolvedValueOnce({ ok: true, modelId: "model-a", latencyMs: 10 })
      .mockImplementationOnce(() => pending.promise);
    const models: ModelInfo[] = [
      { id: "model-a", name: "Model A", source: "manual" },
      { id: "model-b", name: "Model B", source: "manual" },
    ];
    renderPanel({ settings: g03Settings(models), onTestConnection });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.test" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("model-a"));
    fireEvent.click(targetButton("model-b"));
    fireEvent.click(screen.getByRole("button", { name: "settings.models.test" }));
    const elsewhere = screen.getByLabelText("settings.models.name");
    elsewhere.focus();
    await act(async () => pending.resolve({ ok: true, modelId: "model-b", latencyMs: 99 }));
    expect(screen.getByRole("status")).toHaveTextContent("model-b");
    expect(elsewhere).toHaveFocus();
  });

  it("修改端点或密钥后清除旧回执，并忽略使用旧配置的迟到结果", async () => {
    const pending = deferred<ModelConnectionResult>();
    const onTestConnection = vi.fn<() => Promise<ModelConnectionResult>>(async () => ({ ok: true, modelId: "glm-4.6", latencyMs: 10 }));
    const settings = g03Settings(baseSettings.profiles[0]!.models);
    const { rerender } = renderPanel({ settings, onTestConnection, onSetApiKey: vi.fn() });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.test" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("settings.models.test.success"));

    fireEvent.change(screen.getByLabelText("settings.models.baseURL"), { target: { value: "https://changed.invalid/v1" } });
    expect(screen.queryByText("settings.models.test.success")).toBeNull();
    fireEvent.change(screen.getByLabelText("settings.models.apiKey"), { target: { value: "replacement-key" } });
    expect(screen.queryByText("settings.models.test.success")).toBeNull();

    expect(screen.getByRole("button", { name: "settings.models.test" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("settings.models.apiKey"), { target: { value: settings.profiles[0]!.apiKey } });
    onTestConnection.mockImplementationOnce(() => pending.promise);
    fireEvent.click(screen.getByRole("button", { name: "settings.models.test" }));
    expect(onTestConnection).toHaveBeenCalledTimes(2);
    const changedSettings: HarnessSettings = {
      ...settings,
      profiles: [{ ...settings.profiles[0]!, baseURL: "https://changed-again.invalid/v1" }],
    };
    rerender(<ModelsPanel t={t} settings={changedSettings} onPatchSettings={() => {}} onTestConnection={onTestConnection} />);
    await act(async () => pending.resolve({ ok: true, modelId: "glm-4.6", latencyMs: 99 }));
    expect(screen.queryByText("settings.models.test.success")).toBeNull();
    expect(screen.getByRole("button", { name: "settings.models.test" })).toBeEnabled();
  });

  it("没有可导入的新模型时显示空结果，不清空已有单价或模型", async () => {
    const models: ModelInfo[] = [{ id: "model-a", name: "Model A", source: "manual", priceInput: 4, dirty: true }];
    const onFetchModels = vi.fn(async () => [{ id: "model-a", name: "Enriched A", source: "fetch" as const, priceInput: 99 }]);
    const onPatchSettings = vi.fn();
    renderPanel({ settings: g03Settings(models), onFetchModels, onPatchSettings });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.fetch" }));

    await waitFor(() => expect(screen.getByText("settings.models.fetch.noNew")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Model A" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "settings.models.editor.import" })).toBeNull();
    expect(onPatchSettings).not.toHaveBeenCalled();
  });
});

describe("模型设置跨页恢复", () => {
  const settings = { ...baseSettings, profiles: [
    baseSettings.profiles[0]!,
    { ...baseSettings.profiles[0]!, id: "p2", name: "Provider B", apiKey: "b-key" },
  ] };
  const input = () => screen.getByLabelText("settings.models.apiKey");
  const button = (id: string) => screen.getByRole("button", { name: "settings.models." + id });
  const selectSecond = () => fireEvent.click(screen.getByRole("button", { name: /Provider B/ }));
  const edit = (value: string) => fireEvent.change(input(), { target: { value } });
  const openEditor = (onSetApiKey = vi.fn()) => {
    const renders = vi.fn();
    const owner = renderHook((profiles: HarnessSettings["profiles"]) => {
      renders();
      return useProviderEditor(profiles);
    }, { initialProps: settings.profiles });
    const onPatchSettings = vi.fn();
    const open = (current = settings) => renderPanel({
      settings: current, onSetApiKey, onPatchSettings, providerEditor: owner.result.current,
      onTestConnection: vi.fn(), onFetchModels: vi.fn(),
    });
    return { owner, open, renders, onPatchSettings };
  };

  it("离开后恢复原选中项和各自的草稿，编辑不触发上层渲染或提交设置", () => {
    const { open, renders, onPatchSettings } = openEditor();
    const first = open();
    const initial = renders.mock.calls.length;
    edit("first-draft");
    selectSecond();
    edit("");
    expect(renders).toHaveBeenCalledTimes(initial);
    first.unmount();
    const second = open();
    expect(input()).toHaveValue("");
    expect(screen.getByText("settings.models.key.unsaved")).toBeInTheDocument();
    expect(button("test")).toBeDisabled();
    expect(button("fetch")).toBeDisabled();
    edit("b-key");
    expect(button("test")).toBeEnabled();
    fireEvent.click(within(screen.getByTestId("model-provider-list")).getAllByRole("button")[0]!);
    expect(input()).toHaveValue("first-draft");
    expect(onPatchSettings).not.toHaveBeenCalled();
    second.unmount();
    openEditor().open();
    expect(input()).toHaveValue(settings.profiles[0]!.apiKey);
  });

  it("跨页保持保存互斥，离页时失败仍能重试，成功后仅展示宿主确认值", async () => {
    const first = deferred<void>();
    const retry = deferred<void>();
    const commit = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
    const { open } = openEditor(commit);
    const editing = open();
    selectSecond();
    edit("sample-draft");
    fireEvent.click(button("save"));
    editing.unmount();
    const pending = open();
    expect(input()).toHaveValue("sample-draft");
    expect(input()).toBeDisabled();
    expect(button("deleteProvider")).toBeDisabled();
    expect(button("fetch")).toBeDisabled();
    expect(button("test")).toBeDisabled();
    fireEvent.click(button("key.saving"));
    expect(commit).toHaveBeenCalledTimes(1);
    pending.unmount();
    await act(async () => first.reject(new Error("private failure")));
    const failed = open();
    expect(screen.getByRole("alert")).toHaveTextContent("settings.models.key.failed");
    expect(document.body.textContent).not.toMatch(/private failure|sample-draft/);
    expect(input()).toHaveValue("sample-draft");
    expect(button("fetch")).toBeDisabled();
    fireEvent.click(button("save"));
    expect(commit).toHaveBeenNthCalledWith(2, "p2", "sample-draft");
    failed.unmount();
    const committed = { ...settings, profiles: [settings.profiles[0]!, { ...settings.profiles[1]!, apiKey: "confirmed" }] };
    open(committed);
    const name = screen.getByLabelText("settings.models.name");
    name.focus();
    await act(async () => retry.resolve());
    expect(name).toHaveFocus();
    expect(input()).toHaveValue("confirmed");
    expect(button("test")).toBeEnabled();
    expect(button("fetch")).toBeEnabled();
  });

  it("新供应商创建中，先返回的其他设置回执不能重置目标选择", () => {
    const { owner, open, onPatchSettings } = openEditor();
    const panel = open();
    fireEvent.click(button("addProvider"));
    fireEvent.click(button("customProvider"));
    const added = onPatchSettings.mock.calls[0]![0].providerProfiles.updates[0].create;
    owner.rerender([...settings.profiles]);
    panel.unmount();
    const confirmed = { ...settings, profiles: [...settings.profiles, added] };
    owner.rerender(confirmed.profiles);
    open(confirmed);
    expect(screen.getByLabelText("settings.models.name")).toHaveValue(added.name);
  });

  it("离开设置后确认删除配置，旧回执不能清除同编号新配置的编辑", async () => {
    const save = deferred<void>();
    const { owner, open } = openEditor(vi.fn(() => save.promise));
    const editing = open();
    selectSecond();
    edit("old-draft");
    fireEvent.click(button("save"));
    editing.unmount();
    owner.rerender([settings.profiles[0]!]);
    owner.rerender(settings.profiles);
    open();
    expect(input()).toHaveValue(settings.profiles[0]!.apiKey);
    selectSecond();
    expect(input()).toHaveValue("b-key");
    edit("new-draft");
    await act(async () => save.resolve());
    expect(input()).toHaveValue("new-draft");
    expect(button("test")).toBeDisabled();
  });

  it("同一事件内重复保存只提交一次，不同配置可并行，窗口关闭后清空状态", async () => {
    const { owner } = openEditor();
    const editor = owner.result.current;
    const primary = settings.profiles[0]!;
    const secondary = settings.profiles[1]!;
    const a = deferred<void>();
    const b = deferred<void>();
    const commit = vi.fn((id: string) => id === primary.id ? a.promise : b.promise);
    editor.edit(primary, "draft-a");
    editor.edit(secondary, "draft-b");
    const saves = [editor.save(primary, commit), editor.save(primary, commit), editor.save(secondary, commit)];
    expect(commit.mock.calls).toEqual([[primary.id, "draft-a"], [secondary.id, "draft-b"]]);
    b.reject(new Error("failed"));
    await saves[2];
    expect(editor.draft(secondary.id)?.state).toBe("failed");
    expect(editor.draft(primary.id)?.state).toBe("saving");
    owner.unmount();
    a.reject(new Error("late"));
    await Promise.all(saves);
    expect(editor.draft(primary.id)).toBeUndefined();
    expect(editor.draft(secondary.id)).toBeUndefined();
  });
});

describe("ModelsPanel", () => {
  it("供应商列表 + 详情（名称/地址/密钥/模型行）", () => {
    renderPanel();
    expect(screen.getByRole("button", { name: /智谱开放平台/ })).toBeTruthy();
    expect(screen.getByDisplayValue("智谱开放平台")).toBeTruthy();
    expect(screen.getByDisplayValue("https://open.bigmodel.cn/api/paas/v4")).toBeTruthy();
    expect(screen.getByText("glm-4.6")).toBeTruthy();
  });

  it("停用供应商：补丁携带 providerProfiles 更新", () => {
    const onPatchSettings = vi.fn();
    renderPanel({ onPatchSettings });
    fireEvent.click(screen.getByRole("switch", { name: "settings.models.enabled" }));
    expect(onPatchSettings).toHaveBeenCalledTimes(1);
    const patch = onPatchSettings.mock.calls[0]![0];
    expect(JSON.stringify(patch.providerProfiles)).toContain('"enabled":false');
  });

  it("弹窗添加模型（ID + 上下文窗口 + 图片输入）", async () => {
    const onPatchSettings = vi.fn();
    renderPanel({ onPatchSettings });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.addModel" }));
    const dialog = within(screen.getByRole("dialog", { name: "settings.models.editor.add" }));
    fireEvent.change(dialog.getByRole("textbox", { name: "settings.models.editor.id" }), { target: { value: "new-model" } });
    fireEvent.change(dialog.getByRole("textbox", { name: "settings.models.editor.contextWindow" }), { target: { value: "131072" } });
    fireEvent.click(dialog.getByRole("tab", { name: "settings.models.editor.capabilities" }));
    const inputs = dialog.getByRole("group", { name: "settings.models.editor.inputs" });
    fireEvent.click(within(inputs).getByRole("button", { name: "settings.models.editor.image" }));
    fireEvent.click(dialog.getByRole("button", { name: "settings.models.editor.save" }));
    await waitFor(() => expect(onPatchSettings).toHaveBeenCalledOnce());
    expect(onPatchSettings.mock.calls[0][0]).toMatchObject({ modelConfiguration: {
      op: "add", profileId: "p1", models: [{ id: "new-model", contextWindow: 131072, vision: true }],
    } });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("编辑完整配置按原服务提交，重试使用未丢失的草稿，关闭后回焦原行", async () => {
    const onSaveModelConfiguration = vi.fn(async () => {}).mockRejectedValueOnce(new Error("sensitive failure"));
    const onPatchSettings = vi.fn();
    const settings = g03Settings([{ id: "same", source: "manual" }, { id: "other", source: "manual", maxInput: 25 }]);
    settings.profiles.push({ ...settings.profiles[0], id: "p2" });
    renderPanel({ settings, onPatchSettings, onSaveModelConfiguration });
    const trigger = screen.getByRole("button", { name: "settings.models.editor.edit · other" });
    fireEvent.click(trigger);
    const dialog = within(screen.getByRole("dialog", { name: "settings.models.editor.edit" }));
    const field = dialog.getByRole("textbox", { name: "settings.models.editor.maxInput" });
    fireEvent.change(field, { target: { value: "100" } });
    const save = dialog.getByRole("button", { name: "settings.models.editor.save" });
    fireEvent.click(save);
    expect(await dialog.findByRole("alert")).not.toHaveTextContent("sensitive failure");
    expect(field).toHaveValue("100");
    fireEvent.click(save);
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(onPatchSettings).not.toHaveBeenCalled();
    expect(onSaveModelConfiguration).toHaveBeenCalledTimes(2);
    expect(onSaveModelConfiguration).toHaveBeenLastCalledWith({
      op: "edit", profileId: "p1", modelId: "other", changes: { maxInput: 100 }, expected: { maxInput: 25 },
    });
  });

  it("取消删除不提交，失败时可重试，始终只删除一个目标", async () => {
    const onSaveModelConfiguration = vi.fn(async () => {}).mockRejectedValueOnce(new Error("sensitive failure"));
    renderPanel({ onSaveModelConfiguration });
    const trigger = screen.getByRole("button", { name: /settings.models.deleteModel/ });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "settings.models.editor.cancel" }));
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(onSaveModelConfiguration).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    const remove = screen.getByRole("button", { name: "settings.models.editor.remove" });
    fireEvent.click(remove);
    expect(await screen.findByRole("alert")).not.toHaveTextContent("sensitive failure");
    fireEvent.click(remove);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onSaveModelConfiguration).toHaveBeenLastCalledWith({ op: "remove", profileId: "p1", modelId: baseSettings.activeModel });
  });

  it("同服务的密钥和地址回执保留在编草稿，使用最新接口校验且仍按打开时原值防冲突", async () => {
    const onSaveModelConfiguration = vi.fn(async () => {});
    const panel = (apiKey: string, apiFormat: "messages" | "responses", name: string) => {
      const settings = g03Settings([{
        id: "test", name, source: "manual", reasoning: true, reasoningTokenBudget: 1024, maxOutput: 2048,
      }]);
      Object.assign(settings.profiles[0], { apiKey, apiFormat, baseURL: "https://example.invalid/" + apiKey });
      return <ModelsPanel t={t} settings={settings} onPatchSettings={vi.fn()} onSaveModelConfiguration={onSaveModelConfiguration} />;
    };
    const { rerender } = render(panel("first", "messages", "Original"));
    fireEvent.click(screen.getByRole("button", { name: "settings.models.editor.edit · test" }));
    const field = screen.getByRole("textbox", { name: "settings.models.editor.nameModel" });
    fireEvent.change(field, { target: { value: "My draft" } });
    rerender(panel("changed", "messages", "Original"));
    expect(field).toBeInTheDocument();
    expect(field).toHaveValue("My draft");
    rerender(panel("changed", "responses", "Later"));
    const save = screen.getByRole("button", { name: "settings.models.editor.save" });
    fireEvent.click(save);
    expect(screen.getByRole("alert")).toHaveTextContent("settings.models.editor.budgetUnsupported");
    expect(onSaveModelConfiguration).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox", { name: "settings.models.editor.budget" }), { target: { value: "" } });
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onSaveModelConfiguration).toHaveBeenCalledWith({
      op: "edit", profileId: "p1", modelId: "test",
      changes: { name: "My draft", reasoningTokenBudget: null },
      expected: { name: "Original", reasoningTokenBudget: 1024 },
    });
  });

  it("从预设添加供应商并选中", () => {
    const onPatchSettings = vi.fn();
    const { rerender } = renderPanel({ onPatchSettings });
    fireEvent.click(screen.getByRole("button", { name: /settings.models.addProvider/ }));
    fireEvent.click(screen.getByRole("button", { name: "DeepSeek" }));
    const patch = onPatchSettings.mock.calls[0]![0];
    expect(JSON.stringify(patch.providerProfiles)).toContain("DeepSeek");
    // 宿主应用补丁后回推新设置（受控面板）：详情立即可见。
    const created = JSON.parse(JSON.stringify(patch.providerProfiles.updates[0].create));
    rerender(
      <ModelsPanel
        t={t}
        settings={{ ...baseSettings, profiles: [...baseSettings.profiles, created] }}
        onPatchSettings={onPatchSettings}
      />,
    );
    expect(screen.getByDisplayValue("DeepSeek")).toBeTruthy();
  });

  it("明文显示完整 API 密钥，保存后保留输入值", () => {
    const onSetApiKey = vi.fn();
    renderPanel({ onSetApiKey });
    const input = screen.getByLabelText("settings.models.apiKey") as HTMLInputElement;
    expect(input.type).toBe("text");
    expect(input.value).toBe("current-complete-key");
    fireEvent.change(input, { target: { value: "sk-test" } });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.save" }));
    expect(onSetApiKey).toHaveBeenCalledWith("p1", "sk-test");
    expect(input.value).toBe("sk-test");
  });

  it("删除模型需确认，删除后聚焦添加，供应商仍单独删除", async () => {
    const onPatchSettings = vi.fn();
    renderPanel({ onPatchSettings });
    fireEvent.click(screen.getByRole("button", { name: /settings.models.deleteModel/ }));
    const dialog = screen.getByRole("dialog", { name: "settings.models.editor.delete" });
    expect(onPatchSettings).not.toHaveBeenCalled();
    expect(dialog).toHaveTextContent(baseSettings.activeModel);
    fireEvent.click(within(dialog).getByRole("button", { name: "settings.models.editor.remove" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "settings.models.addModel" })).toHaveFocus());
    expect(onPatchSettings).toHaveBeenCalledWith({ modelConfiguration: { op: "remove", profileId: "p1", modelId: baseSettings.activeModel } });
    fireEvent.click(screen.getByRole("button", { name: /settings.models.deleteProvider/ }));
    const last = onPatchSettings.mock.calls.at(-1)![0];
    expect(JSON.stringify(last.providerProfiles)).toContain('"removeIds":["p1"]');
  });

  it("按导入缺省值补齐新模型并排除已保存的模型", async () => {
    const onFetchModels = vi.fn(async () => [
      { id: "glm-4.6", name: "glm-4.6", source: "fetch" as const },
      { id: "glm-5", name: "glm-5", source: "fetch" as const },
    ]);
    const onPatchSettings = vi.fn();
    renderPanel({ onPatchSettings, onFetchModels });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.fetch" }));
    const dialog = await screen.findByRole("dialog", { name: "settings.models.editor.import" });
    const picker = within(dialog);
    expect(picker.queryByRole("button", { name: baseSettings.activeModel })).toBeNull();
    const option = picker.getByRole("button", { name: "glm-5" });
    if (option.getAttribute("aria-pressed") === "false") fireEvent.click(option);
    fireEvent.click(picker.getByRole("tab", { name: "settings.models.editor.defaults" }));
    fireEvent.change(picker.getByRole("textbox", { name: "settings.models.editor.contextWindow" }), { target: { value: "8000" } });
    fireEvent.change(picker.getByRole("textbox", { name: "settings.models.editor.maxOutput" }), { target: { value: "800" } });
    fireEvent.click(picker.getByRole("button", { name: /settings\.models\.editor\.import/ }));
    await waitFor(() => expect(onPatchSettings).toHaveBeenCalledOnce());
    expect(onPatchSettings.mock.calls[0][0].modelConfiguration).toMatchObject({
      op: "add", profileId: "p1", models: [{ id: "glm-5", contextWindow: 8000, maxOutput: 800 }],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

 it("saves the selected API format as a profile mutation", () => {
   const onPatchSettings = vi.fn();
   renderPanel({ onPatchSettings });
   const picker = screen.getByRole("button", { name: "settings.models.apiFormat" });
   expect(picker.textContent).toContain("Chat Completions");
   fireEvent.click(picker);
   expect(screen.getByRole("button", { name: "Chat Completions (/chat/completions)", pressed: true })).toBeTruthy();
   fireEvent.click(screen.getByRole("button", { name: "Responses (/responses)" }));
   expect(screen.queryByRole("dialog")).toBeNull();
   expect(onPatchSettings.mock.calls[0][0].providerProfiles.updates).toEqual([
     { id: "p1", changes: { apiFormat: "responses" } },
   ]);
 });
