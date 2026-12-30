// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { Composer } from "./Composer";
import type { HarnessSettings } from "../../../shared/ipc";

// B5-4「输入法均可用」独立验收：主输入卡在 IME 组合期间的 Enter（候选确认）
// 不得误发送，组合结束后的普通 Enter 才发送并清空。本功能不应改变输入语义。

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const settings = {
  profiles: [{ id: "p1", name: "Provider", kind: "openai", apiKey: "", baseURL: "", enabled: true, models: [{ id: "model-1", source: "preset" }] }],
  activeProfileId: "p1", activeModel: "model-1", workspaceRoot: "D:/workspace", permissionMode: "full",
} as unknown as HarnessSettings;
const t = (key: string) => key;

function renderComposer(onSend: ComponentProps<typeof Composer>["onSend"]) {
  return render(
    <Composer t={t} mode="existing" streaming={false} settings={settings}
      onPatchSettings={() => {}} onSend={onSend} onStop={() => {}} />,
  );
}

it("IME 组合期间的 Enter 不发送，组合结束后 Enter 才发送并清空", () => {
  const onSend = vi.fn();
  renderComposer(onSend);
  const area = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(area, { target: { value: "中文输入" } });
  // 组合中：isComposing=true 的 Enter 属于候选确认（真实 IME 置 isComposing）。
  fireEvent.keyDown(area, { key: "Enter", isComposing: true });
  expect(onSend).not.toHaveBeenCalled();
  expect(area).toHaveValue("中文输入");
  // 组合结束后的普通 Enter 发送并清空。
  fireEvent.keyDown(area, { key: "Enter" });
  expect(onSend).toHaveBeenCalledExactlyOnceWith("中文输入", []);
  expect(area).toHaveValue("");
});

it("Shift+Enter 换行不发送，普通 Enter 发送", () => {
  const onSend = vi.fn();
  renderComposer(onSend);
  const area = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(area, { target: { value: "line" } });
  fireEvent.keyDown(area, { key: "Enter", shiftKey: true });
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.keyDown(area, { key: "Enter" });
  expect(onSend).toHaveBeenCalledExactlyOnceWith("line", []);
});