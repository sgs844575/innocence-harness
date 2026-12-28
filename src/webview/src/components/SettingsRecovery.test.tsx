// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createT } from "../lib/i18n";
import { useSettings } from "../state/useSettings";
import { SettingsView, type SettingsSection } from "./SettingsView";
import { useProviderEditor } from "./settings/useProviderKeyDraft";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Surface({ section, lang = "zh-CN" }: { section: SettingsSection | "workspace"; lang?: string }) {
  const { settings, readState, retryRead, patch, saveApiKey } = useSettings();
  const editor = useProviderEditor(settings?.profiles);
  if (section === "workspace") return <button>Workspace</button>;
  return (
    <SettingsView
      t={createT(lang)}
      providerEditor={editor}
      settings={settings}
      readState={readState}
      onRetryRead={retryRead}
      section={section}
      appInfo={null}
      onPatchSettings={patch}
      onSetApiKey={saveApiKey}
      onSetTheme={() => {}}
    />
  );
}

it.each(["models", "appearance", "general"] as const)("读取失败时 %s 展示重试，成功后恢复标题焦点", async (section) => {
  let fail!: (reason: Error) => void;
  let recover!: (settings: unknown) => void;
  const getHarnessSettings = vi.fn()
    .mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }))
    .mockReturnValueOnce(new Promise((resolve) => { recover = resolve; }));
  vi.stubGlobal("innocencecode", { getHarnessSettings });
  render(<Surface section={section} />);
  expect(screen.getByRole("status")).toHaveTextContent("正在读取设置…");
  expect(screen.queryByText(/暂无模型服务/)).toBeNull();
  await act(async () => fail(new Error("sensitive-marker")));
  expect(screen.getByRole("alert")).toHaveTextContent("未能读取设置。");
  expect(document.body.textContent).not.toContain("sensitive-marker");
  expect(screen.queryByText(/暂无模型服务/)).toBeNull();
  expect(screen.queryByTestId("models-panel")).toBeNull();
  const retry = screen.getByRole("button", { name: "重试" });
  retry.focus();
  fireEvent.click(retry);
  expect(screen.getByRole("status")).toHaveFocus();
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  await act(async () => recover({ profiles: [], permissionMode: "ask", themeMode: "dark" }));
  expect(screen.getByRole("heading", { level: 1 })).toHaveFocus();
  expect(getHarnessSettings).toHaveBeenCalledTimes(2);
  if (section === "models") {
    expect(screen.getByText(/暂无模型服务/)).toBeVisible();
    expect(screen.getByRole("button", { name: "添加供应商" })).toBeEnabled();
  }
});

it("重试中可以浏览独立分区，迟到回执不会夺取焦点", async () => {
  let recover!: (settings: unknown) => void;
  const getHarnessSettings = vi.fn()
    .mockRejectedValueOnce(new Error("fixture"))
    .mockReturnValueOnce(new Promise((resolve) => { recover = resolve; }));
  vi.stubGlobal("innocencecode", { getHarnessSettings });
  const page = (section: SettingsSection) => <><button>Navigation</button><Surface section={section} lang="en-US" /></>;
  const { rerender } = render(page("models"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load settings.");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(screen.getByRole("status")).toHaveTextContent("Loading settings…");
  const nav = screen.getByText("Navigation");
  nav.focus();
  rerender(page("about"));
  expect(screen.queryByText("Loading settings…")).toBeNull();
  rerender(page("models"));
  await act(async () => recover({ profiles: [] }));
  expect(screen.getByRole("button", { name: "Add provider" })).toBeEnabled();
  expect(nav).toHaveFocus();
});

it("无法访问宿主时不展示无效的重试或添加入口", () => {
  vi.stubGlobal("innocencecode", undefined);
  render(<Surface section="models" lang="en-US" />);
  expect(screen.getByRole("status")).toHaveTextContent("Settings are unavailable in this environment.");
  expect(screen.queryByRole("button")).toBeNull();
});

it("密钥回执可在设置页卸载后到达，失败能重试，成功取宿主确认值", async () => {
  const profile = { id: "p", name: "示例", apiKey: "", baseURL: "", enabled: true, models: [] };
  let fail!: (error: Error) => void;
  let save!: (snapshot: unknown) => void;
  const setProviderApiKey = vi.fn()
    .mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }))
    .mockReturnValueOnce(new Promise((resolve) => { save = resolve; }));
  const getHarnessSettings = vi.fn().mockResolvedValue({ profiles: [profile] });
  vi.stubGlobal("innocencecode", { getHarnessSettings, setProviderApiKey });
  const { rerender } = render(<Surface section="models" />);
  const key = "API 密钥";
  fireEvent.change(await screen.findByLabelText(key), { target: { value: "demo-key" } });
  rerender(<Surface section="general" />);
  rerender(<Surface section="models" />);
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  rerender(<Surface section="workspace" />);
  await act(async () => fail(new Error("sensitive-marker")));
  rerender(<Surface section="models" />);
  expect(screen.getByLabelText(key)).toHaveValue("demo-key");
  expect(screen.getByRole("alert")).toHaveTextContent("未能保存密钥。请重试。");
  expect(document.body.textContent).not.toMatch(/demo-key|sensitive-marker/);
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  rerender(<Surface section="workspace" />);
  await act(async () => save({ profiles: [{ ...profile, apiKey: "confirmed" }] }));
  rerender(<Surface section="models" />);
  expect(screen.getByLabelText(key)).toHaveValue("confirmed");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(setProviderApiKey.mock.calls).toEqual([["p", "demo-key"], ["p", "demo-key"]]);
  expect(getHarnessSettings).toHaveBeenCalledOnce();
});
