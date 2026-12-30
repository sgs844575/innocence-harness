// @vitest-environment jsdom
import { useState, type ComponentProps } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createT } from "../../lib/i18n";
import type { SubagentRun } from "../../state/subagentRuns";
import type { SubagentSource } from "../../state/subagentIdentity";
import { RightDock } from "../RightDock";

afterEach(cleanup);
const t = createT("zh-CN");
const none = () => null;
const props: ComponentProps<typeof RightDock> = {
  tabs: [{ id: "subagents", kind: "subagents", createdAt: 1 }], activeTabId: "subagents", t,
  runs: [], onActivateTab: none, onCloseTab: none, onNewTab: none,
  renderAuxTab: none, renderBrowserTab: none, renderReviewTab: none, renderTerminalTab: none,
};

function source(overrides: Partial<SubagentSource> = {}): SubagentSource {
  return { sessionId: "parent", title: "同名会话", state: "ready", onRetry: vi.fn(), onReturn: vi.fn(), ...overrides };
}

function run(childId: string, overrides: Partial<SubagentRun> = {}): SubagentRun {
  return {
    childId, parentSessionId: "parent", parentInvocationId: "inv-" + childId,
    shortId: "#" + childId, displayName: "复核员", description: "检查说明文件", prompt: "PRIVATE-" + childId,
    agentType: "internal-type", status: "running", phase: "running", canCancel: true, text: "", startedAt: 2000,
    entries: [], ...overrides,
  };
}
function history(n: number) {
  return Array.from({ length: n }, (_, i) => run("D" + i, {
    status: "completed", phase: undefined, startedAt: (i + 1) * 1000, endedAt: (i + 5) * 1000,
  }));
}

function Dock(input: Partial<ComponentProps<typeof RightDock>>) {
  const [archive, setArchive] = useState(false);
  const [selected, select] = useState<string | null>(null);
  return <RightDock {...props} selectedChildId={selected} onSelect={select}
    subagentsArchive={archive} onSubagentsArchive={setArchive} {...input} />;
}

it("列表按来源和实际运行定位，同名任务独立受控，不向列表泄漏指令正文", () => {
  const onCancelRun = vi.fn();
  const entries = [
    run("A", { parentSessionId: "another", displayName: "别的会话", prompt: "PRIVATE-ANOTHER" }),
    run("A"), run("B", { phase: "queued" }), run("C", { phase: undefined, canCancel: false }),
  ];
  render(<Dock runs={entries} subagentSource={source()} onCancelRun={onCancelRun} />);
  expect(screen.getAllByTestId("subagent-open")).toHaveLength(3);
  expect(screen.getByTestId("subagent-dock")).not.toHaveTextContent(/PRIVATE-|别的会话|internal-type/);
  const open = screen.getByRole("button", { name: /复核员.*#A.*运行中.*检查说明文件.*同名会话/ });
  expect(screen.getByRole("button", { name: /#B.*排队中/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /#C.*进行中/ })).toBeTruthy();
  const stop = screen.getByRole("button", { name: /停止 复核员.*#A.*同名会话/ });
  expect(stop).toBeEnabled();
  expect(screen.getByRole("button", { name: /停止 复核员.*#C/ })).toBeDisabled();
  expect(screen.getByText(t("subagent.stopNo"))).toBeTruthy();
  fireEvent.click(stop);
  expect(onCancelRun).toHaveBeenCalledExactlyOnceWith("A");
  expect(open).toHaveFocus();
  fireEvent.click(open);
  expect(screen.getByTestId("subagent-detail-title")).toHaveFocus();
  expect(screen.getByText("PRIVATE-A")).toBeTruthy();
  expect(screen.queryByText("PRIVATE-ANOTHER")).toBeNull();
  expect(screen.getByText("A")).toBeTruthy();
  expect(screen.getByText(/同名会话/)).toBeTruthy();
  expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(false);
  expect(screen.getByRole("button", { name: /复核员.*#A.*运行中.*检查说明文件/ })).toHaveFocus();
});

it("归档展示最近三项，查看全部可访问全部历史，Esc 分层回到原行与原入口", () => {
  const entries = history(123);
  render(<Dock runs={entries} subagentSource={source()} />);
  expect(screen.getByText(t("subagent.noLive"))).toBeTruthy();
  expect(screen.getByText("123")).toBeTruthy();
  expect(screen.getAllByTestId("subagent-open").map(b => b.dataset.childId)).toEqual(["D122", "D121", "D120"]);
  fireEvent.click(screen.getByTestId("subagent-archive"));
  expect(screen.getByTestId("subagent-archive-back")).toHaveFocus();
  expect(screen.getAllByTestId("subagent-open")).toHaveLength(123);
  fireEvent.click(screen.getAllByTestId("subagent-open").at(-1)!);
  expect(screen.getByTestId("subagent-detail-title")).toHaveFocus();
  expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(false);
  expect(screen.getAllByTestId("subagent-open").at(-1)).toHaveFocus();
  expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(false);
  expect(screen.getByTestId("subagent-archive")).toHaveFocus();
  expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(true);
});

it("名称内字面占位符不能替换真实停止目标，未关联时不能残留旧详情", () => {
  const entries = [run("B", { displayName: "标题 {ref} {parent}" })];
  const origin = source();
  const page = (unlinked: boolean) =>
    <Dock runs={entries} selectedChildId="B" subagentSource={{ ...origin, unlinked }} />;
  const view = render(page(false));
  expect(screen.getByTestId("subagent-stop")).toHaveAccessibleName("停止 标题 {ref} {parent}，#B，所属会话 同名会话");
  view.rerender(page(true));
  expect(screen.getByText(t("subagent.unlinked"))).toBeTruthy();
  expect(screen.getByTestId("subagent-dock")).not.toHaveTextContent("PRIVATE-B");
});

it("读取失败、未关联与重试不妨碍实时列表；来源失效立即撤掉过期详情", () => {
  const entries = [run("A"), ...history(3)];
  const origin = source({ state: "loading", unlinked: true });
  const view = render(<Dock runs={entries} subagentSource={origin} />);
  expect(screen.getByText(t("subagent.loadTitle"))).toBeTruthy();
  expect(screen.getByText(t("subagent.unlinked"))).toBeTruthy();
  expect(screen.getAllByTestId("subagent-open")).toHaveLength(1);
  view.rerender(<Dock runs={entries} subagentSource={{ ...origin, state: "error" }} />);
  expect(screen.getByRole("alert")).toHaveTextContent(t("subagent.errorTitle"));
  fireEvent.click(screen.getByRole("button", { name: t("subagent.retry") }));
  expect(origin.onRetry).toHaveBeenCalledOnce();
  view.rerender(<Dock runs={entries} selectedChildId="A" subagentSource={{ ...origin, state: "gone" }} />);
  expect(screen.getByRole("alert")).toHaveTextContent(t("subagent.sourceGone"));
  expect(screen.getByTestId("subagent-dock")).not.toHaveTextContent(/PRIVATE-|复核员/);
  fireEvent.click(screen.getByRole("button", { name: t("subagent.backSession") }));
  expect(origin.onReturn).toHaveBeenCalledOnce();
  view.rerender(<Dock runs={[]} subagentSource={source()} subagentsArchive />);
  expect(screen.getByText(t("subagent.noArchive"))).toBeTruthy();
});

it("停止、失败、重试和正常结束保留同一详情，不向新调用复用旧控制", () => {
  const origin = source();
  const onCancelRun = vi.fn();
  const show = (patch: Partial<SubagentRun>, cancel = onCancelRun) =>
    <Dock selectedChildId="A" onCancelRun={cancel} runs={[run("A", patch)]} subagentSource={origin} />;
  const view = render(show({ phase: "queued" }));
  expect(screen.getByText(t("subagent.readyMsg"))).toBeTruthy();
  fireEvent.click(screen.getByTestId("subagent-stop"));
  expect(onCancelRun).toHaveBeenCalledExactlyOnceWith("A");
  expect(screen.getByTestId("subagent-detail-title")).toHaveFocus();
  view.rerender(show({ stopping: true }));
  expect(screen.getByTestId("subagent-stop")).toBeDisabled();
  expect(screen.getByText(t("subagent.stopping"))).toBeTruthy();
  fireEvent.click(screen.getByTestId("subagent-stop"));
  view.rerender(show({ cancelFailed: true }));
  expect(screen.getByRole("alert")).toHaveTextContent(t("subagent.denyText"));
  expect(screen.getByTestId("subagent-stop")).toBeEnabled();
  const next = vi.fn();
  view.rerender(show({ resumed: true, parentInvocationId: "again" }, next));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(/已续跑/)).toBeTruthy();
  fireEvent.click(screen.getByTestId("subagent-stop"));
  expect(next).toHaveBeenCalledExactlyOnceWith("A");
  expect(onCancelRun).toHaveBeenCalledOnce();
  view.rerender(show({ status: "cancelled", endedAt: 5000, cancelFailed: true, stopping: true }));
  expect(screen.getByText(t("subagent.cancelled"))).toBeTruthy();
  expect(screen.queryByTestId("subagent-stop")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByTestId("subagent-detail-title")).toBeTruthy();
});

it("辅助对话详情标明来源，保留原会话和主会话入口，Esc 按打开路径返回", () => {
  const parent = source({ title: "Side", auxiliary: true, returnToAux: true, onMain: vi.fn(), onReturnAux: vi.fn() });
  const select = vi.fn();
  render(<Dock t={createT("en-US")} selectedChildId="A" runs={[run("A")]} subagentSource={parent} onSelect={select} />);
  expect(screen.getByText(/Side chat.*Side/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "View main chat runs" }));
  expect(parent.onMain).toHaveBeenCalledOnce();
  fireEvent.keyDown(screen.getByTestId("subagent-detail-title"), { key: "Escape", isComposing: true });
  fireEvent.keyDown(screen.getByTestId("subagent-detail-title"), { key: "Escape", keyCode: 229 });
  fireEvent.keyDown(screen.getByTestId("subagent-detail-title"), { key: "Escape", repeat: true });
  expect(parent.onReturnAux).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByTestId("subagent-detail-title"), { key: "Escape" });
  expect(parent.onReturnAux).toHaveBeenCalledOnce();
  expect(select).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Back to side chat" })).toBeTruthy();
});

it("未知计时依据不填零，老记录用类型或通称，状态和完整名称可访问", () => {
  const name = "LongName".repeat(50);
  const entries = [
    run("A", { displayName: undefined, startedAt: 0 }),
    run("B", { displayName: undefined, agentType: undefined, description: "", startedAt: 0 }),
    run("C", { displayName: name, startedAt: 0 }),
  ];
  render(<Dock runs={entries} subagentSource={source()} />);
  expect(screen.getByText("internal-type")).toBeTruthy();
  expect(within(screen.getByRole("button", { name: /^子代理.*#B/ })).getByText(t("subagent.agent"))).toBeTruthy();
  expect(screen.getByTitle(name)).toBeTruthy();
  expect(screen.queryByTestId("subagent-duration")).toBeNull();
  const row = screen.getAllByTestId("subagent-open").at(-1)!;
  expect(within(row).getByText("#C")).toBeTruthy();
  fireEvent.click(row);
  expect(screen.getByTestId("subagent-detail-title")).toHaveTextContent(name);
});
