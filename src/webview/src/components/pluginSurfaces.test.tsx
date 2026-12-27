// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RightDock } from "./RightDock";
import { SettingsSidebar } from "./SettingsSidebar";
import { SettingsView, type SettingsSection } from "./SettingsView";
import { ToolRow } from "./chat/ToolRow";

const slot = { key: "notes:entry", id: "entry", labelKey: "notes.title", render: () => "Note body" };
const clients = vi.hoisted(() => vi.fn());
vi.mock("../state/pluginClients", () => ({ usePluginClients: clients }));
const t = (key: string) => key;
const inactive = { panels: [], settings: [], toolCardFor: () => undefined };
afterEach(cleanup);

function Dock() {
  return (
    <RightDock
      t={t} tabs={[]} activeTabId={null} runs={[]}
      onActivateTab={vi.fn()} onCloseTab={vi.fn()} onNewTab={vi.fn()}
      renderAuxTab={() => null} renderReviewTab={() => null}
      renderTerminalTab={() => null} renderBrowserTab={() => null}
    />
  );
}

it("侧面板支持打开、返回和停用时立即撤下扩展内容", () => {
  clients.mockReturnValue({ ...inactive, panels: [slot] });
  const view = render(<Dock />);
  const open = () => fireEvent.click(screen.getByRole("button", { name: "notes.title" }));
  open();
  expect(screen.getByText("Note body").textContent).toBe("Note body");
  fireEvent.click(screen.getByRole("button", { name: "dock.back" }));
  open();
  clients.mockReturnValue(inactive);
  view.rerender(<Dock />);
  expect(screen.queryByText("Note body")).toBeNull();
  expect(screen.queryByText("notes.title")).toBeNull();
  expect(screen.getByText("dock.home.title")).toBeTruthy();
});

function Settings() {
  const [section, select] = useState<SettingsSection>("appearance");
  return (
    <>
      <SettingsSidebar t={t} section={section} onSelect={select} onBack={vi.fn()} />
      <SettingsView t={t} section={section} settings={null} appInfo={null} onPatchSettings={vi.fn()} onSetTheme={vi.fn()} />
    </>
  );
}

it("设置侧栏使用扩展独立命名空间，失效后移除内容和分组", () => {
  clients.mockReturnValue({ ...inactive, settings: [{ ...slot, id: "models", key: "notes:models" }] });
  const view = render(<Settings />);
  fireEvent.click(screen.getByRole("button", { name: "notes.title" }));
  expect(screen.getByText("Note body").textContent).toBe("Note body");
  expect(screen.getByRole("button", { name: "settings.section.models" }).getAttribute("aria-pressed")).toBe("false");
  clients.mockReturnValue(inactive);
  view.rerender(<Settings />);
  expect(screen.queryByText("Note body")).toBeNull();
  expect(screen.queryByText("settings.group.extensions")).toBeNull();
  expect(screen.queryByText("notes.title")).toBeNull();
});

it("窄窗中长扩展标题可以换行，侧栏提供完整名称", () => {
  const name = "extension.longUntranslatedName.settings";
  clients.mockReturnValue({ ...inactive, settings: [{ ...slot, labelKey: name }] });
  render(<Settings />);
  const button = screen.getByRole("button", { name });
  fireEvent.click(button);
  expect(button).toHaveAttribute("title", name);
  expect(screen.getByRole("heading", { name })).toHaveClass("wrap-anywhere");
});

it("扩展渲染异常不影响主界面", () => {
  clients.mockReturnValue({ ...inactive, panels: [{ ...slot, render() { throw new Error("failed"); } }] });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    render(<Dock />);
    fireEvent.click(screen.getByRole("button", { name: "notes.title" }));
    expect(screen.getByRole("alert").textContent).toBe("plugin.view.failed");
    expect(screen.getByRole("tablist")).toBeTruthy();
  } finally {
    log.mockRestore();
  }
});

it("工具卡标题只在启用时显示，仍可查看原始工具名和失败详情", () => {
  const row = { id: "call", toolName: "notes", verbKey: "tool.verb.default", title: "notes", running: false, isError: true, resultText: "failed" };
  clients.mockReturnValue({ ...inactive, toolCardFor: () => ({ title: "Notes", renderResult: false }) });
  const view = render(<ToolRow t={t} row={row} />);
  expect(screen.getByText("Notes")).toBeTruthy();
  expect(screen.getByText("notes")).toBeTruthy();
  expect(screen.getByText("failed")).toBeTruthy();
  clients.mockReturnValue(inactive);
  view.rerender(<ToolRow t={t} row={row} />);
  expect(screen.queryByText("Notes")).toBeNull();
});
