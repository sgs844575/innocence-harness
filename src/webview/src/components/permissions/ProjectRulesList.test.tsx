// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PermissionRuleEntry, PermissionRuleList, PermissionResult } from "../../../../shared/ipc";
import { zhCN } from "../../lib/i18n";
import { ProjectRulesList } from "./ProjectRulesList";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as unknown as { innocencecode?: unknown }).innocencecode;
});

const t = (key: string): string => zhCN[key] ?? key;

type RuleEntry = PermissionRuleEntry;
type RuleResult = PermissionResult;
const rule = (entry: RuleEntry): RuleEntry => entry;

const allowRule = rule({ token: "allow-1", kind: "allow", spec: "Read(docs/guide.md)" });
const secondAllowRule = rule({ token: "allow-2", kind: "allow", spec: "Read(README.md)" });
const denyRule = rule({ token: "deny-1", kind: "deny", spec: "Read(.env)" });

function list(rules: RuleEntry[] = [allowRule, secondAllowRule, denyRule]): PermissionRuleList {
  return { ok: true, project: "innocence-harness", file: ".innocence/config.json", rules };
}

function mockBridge() {
  const bridge = {
    listPermissionRules: vi.fn<(_sessionId: string) => Promise<PermissionRuleList>>(async () => list()),
    revokePermissionRule: vi.fn<(_sessionId: string, _token: string) => Promise<RuleResult>>(async () => ({ ok: true })),
  };
  (window as unknown as { innocencecode: unknown }).innocencecode = bridge;
  return bridge;
}

async function flush(): Promise<void> {
  await act(async () => {});
  await Promise.resolve();
}

function ruleRow(spec: string): HTMLElement {
  const row = screen.getByText(spec, { exact: false }).closest("li");
  expect(row, `缺少规则行 ${spec}`).toBeTruthy();
  return row!;
}

async function renderRules(bridge: ReturnType<typeof mockBridge>, extra: Partial<Parameters<typeof ProjectRulesList>[0]> = {}) {
  const view = render(<ProjectRulesList t={t} sessionId="session-1" {...extra} />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(bridge.listPermissionRules).toHaveBeenCalledWith("session-1");
  return view;
}

describe("ProjectRulesList 共用规则清单", () => {
  it("按会话读取规则，以允许和拒绝分组显示目标项目、配置与范围", async () => {
    const bridge = mockBridge();
    await renderRules(bridge);
    expect(screen.getByRole("heading", { name: "本项目规则" })).toBeTruthy();
    expect(screen.getByText("innocence-harness")).toBeTruthy();
    expect(screen.getByText(".innocence/config.json")).toBeTruthy();
    expect(screen.getByRole("region", { name: "允许" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "拒绝" })).toBeTruthy();
    expect(screen.getAllByText("permissions.allow · Read(docs/guide.md)", { exact: false })).toHaveLength(1);
    expect(screen.getByText("permissions.deny · Read(.env)", { exact: false })).toBeTruthy();
    expect(screen.getAllByText(/作用范围 · 本项目/)).toHaveLength(3);
    expect(screen.getAllByText("仅限本项目中对 docs/guide.md 的读取", { exact: true })).toHaveLength(1);
    expect(bridge.listPermissionRules).toHaveBeenCalledTimes(1);
  });

  it("有效空列表显示为空，不误报读取失败", async () => {
    const bridge = mockBridge();
    bridge.listPermissionRules.mockResolvedValue(list([]));
    await renderRules(bridge);
    expect(screen.getByText("暂无项目规则")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /撤销规则/ })).toBeNull();
  });

  it.each([
    { ok: false, reasonCode: "configInvalid" },
    { ok: false, reasonCode: "readFailed" },
  ] as const)("加载失败 $reasonCode 显示错误并可重新读取", async (failure) => {
    const bridge = mockBridge();
    bridge.listPermissionRules.mockResolvedValueOnce(failure).mockResolvedValueOnce(list());
    await renderRules(bridge);
    expect(screen.getByRole("alert")).toHaveTextContent("无法读取规则");
    expect(screen.queryByText("暂无项目规则")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    await flush();
    expect(bridge.listPermissionRules).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Read(docs/guide.md)", { exact: false })).toBeTruthy();
  });

  it("无项目响应显示无工作区而不是读取失败或空列表", async () => {
    const bridge = mockBridge();
    bridge.listPermissionRules.mockResolvedValue({ ok: false, reasonCode: "noWorkspace" });
    await renderRules(bridge);
    expect(screen.getByText("没有可用工作区")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("暂无项目规则")).toBeNull();
    expect(screen.queryByRole("button", { name: "重新读取" })).toBeNull();
  });

  it("会话 ID 为空时显示无工作区且不读取规则", () => {
    const bridge = mockBridge();
    render(<ProjectRulesList t={t} sessionId="" />);
    expect(screen.getByText("没有可用工作区")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(bridge.listPermissionRules).not.toHaveBeenCalled();
  });

  it("规则读取中显示加载状态", async () => {
    const bridge = mockBridge();
    bridge.listPermissionRules.mockReturnValue(new Promise(() => {}));
    render(<ProjectRulesList t={t} sessionId="session-1" />);
    expect(screen.getByRole("status")).toHaveTextContent("正在读取规则");
  });

  it("撤销先取消再确认，只把选中 token 交给主进程", async () => {
    const bridge = mockBridge();
    bridge.listPermissionRules
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(list([secondAllowRule, denyRule]));
    await renderRules(bridge);
    const selected = ruleRow("Read(docs/guide.md)");
    const neighbor = ruleRow("Read(README.md)");
    fireEvent.click(within(selected).getByRole("button", { name: "撤销规则：仅限本项目中对 docs/guide.md 的读取" }));
    expect(bridge.revokePermissionRule).not.toHaveBeenCalled();
    expect(within(selected).getByRole("group", { name: "撤销这条规则？" })).toBeTruthy();
    fireEvent.click(within(selected).getByRole("button", { name: "取消" }));
    expect(bridge.revokePermissionRule).not.toHaveBeenCalled();
    fireEvent.click(within(selected).getByRole("button", { name: "撤销规则：仅限本项目中对 docs/guide.md 的读取" }));
    fireEvent.click(within(selected).getByRole("button", { name: "确认撤销：仅限本项目中对 docs/guide.md 的读取" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(bridge.revokePermissionRule).toHaveBeenCalledWith("session-1", "allow-1");
    expect(screen.queryByText("Read(docs/guide.md)", { exact: false })).toBeNull();
    expect(screen.getByText("Read(README.md)", { exact: false })).toBeTruthy();
    expect(neighbor.isConnected).toBe(true);
    expect(screen.getByText("已撤销，后续调用将重新判定。")).toBeTruthy();
  });

  it("撤销中防止重复确认，按钮显示进行中状态", async () => {
    const bridge = mockBridge();
    let finish!: (result: RuleResult) => void;
    bridge.revokePermissionRule.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await renderRules(bridge);
    const selected = ruleRow("Read(docs/guide.md)");
    fireEvent.click(within(selected).getByRole("button", { name: "撤销规则：仅限本项目中对 docs/guide.md 的读取" }));
    const confirm = within(selected).getByRole("button", { name: "确认撤销：仅限本项目中对 docs/guide.md 的读取" });
    fireEvent.click(confirm);
    expect(confirm).toBeDisabled();
    expect(confirm).toHaveTextContent("正在撤销…");
    fireEvent.click(confirm);
    expect(bridge.revokePermissionRule).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ok: true }));
    await flush();
  });

  it("撤销失败保留原行和相邻规则，并显示失败原因", async () => {
    const bridge = mockBridge();
    bridge.revokePermissionRule.mockResolvedValue({ ok: false, reasonCode: "writeFailed" });
    await renderRules(bridge);
    const selected = ruleRow("Read(docs/guide.md)");
    fireEvent.click(within(selected).getByRole("button", { name: "撤销规则：仅限本项目中对 docs/guide.md 的读取" }));
    fireEvent.click(within(selected).getByRole("button", { name: "确认撤销：仅限本项目中对 docs/guide.md 的读取" }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("alert")).toHaveTextContent("撤销失败，请重新读取");
    expect(screen.getByText("Read(README.md)", { exact: false })).toBeTruthy();
    expect(screen.getAllByText("Read(.env)", { exact: false }).length).toBeGreaterThan(0);
    expect(bridge.revokePermissionRule).toHaveBeenCalledWith("session-1", "allow-1");
  });

  it("确认撤销后离开列表再返回，完成中的撤销仍会更新清单", async () => {
    const bridge = mockBridge();
    let finish!: (result: RuleResult) => void;
    bridge.revokePermissionRule.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    bridge.listPermissionRules
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(list([secondAllowRule, denyRule]));
    const onBackToRequest = vi.fn();
    await renderRules(bridge, { onBackToRequest });
    const selected = ruleRow("Read(docs/guide.md)");
    fireEvent.click(within(selected).getByRole("button", { name: "撤销规则：仅限本项目中对 docs/guide.md 的读取" }));
    fireEvent.click(within(selected).getByRole("button", { name: "确认撤销：仅限本项目中对 docs/guide.md 的读取" }));
    await act(async () => finish({ ok: true }));
    await flush();
    expect(bridge.revokePermissionRule).toHaveBeenCalledWith("session-1", "allow-1");
    expect(screen.queryByText("Read(docs/guide.md)", { exact: false })).toBeNull();
    expect(screen.getByText("Read(README.md)", { exact: false })).toBeTruthy();
  });

  it("连续撤销使用主机返回的新 token，并重新显示后来加入的规则", async () => {
    const bridge = mockBridge();
    bridge.revokePermissionRule.mockResolvedValue({ ok: true });
    bridge.listPermissionRules
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(list([{ token: "allow-2@2", kind: "allow", spec: "Read(README.md)" }, denyRule]))
      .mockResolvedValueOnce(list([{ token: "deny-1@3", kind: "deny", spec: "Read(.env)" }]))
      .mockResolvedValueOnce(list([{ token: "allow-1@4", kind: "allow", spec: "Read(docs/guide.md)" }, denyRule]));
    await renderRules(bridge);
    for (const [spec, token] of [["Read(docs/guide.md)", "allow-1"], ["Read(README.md)", "allow-2@2"]] as const) {
      const row = ruleRow(spec);
      fireEvent.click(within(row).getByRole("button", { name: `撤销规则：仅限本项目中对 ${spec.slice(5, -1)} 的读取` }));
      fireEvent.click(within(row).getByRole("button", { name: `确认撤销：仅限本项目中对 ${spec.slice(5, -1)} 的读取` }));
      await flush();
      expect(bridge.revokePermissionRule).toHaveBeenLastCalledWith("session-1", token);
      expect(screen.getByText("已撤销，后续调用将重新判定。")).toBeTruthy();
    }
    expect(bridge.listPermissionRules).toHaveBeenCalledTimes(3);
    await renderRules(bridge);
    expect(screen.getByText("Read(docs/guide.md)", { exact: false })).toBeTruthy();
    expect(screen.getAllByText("Read(.env)", { exact: false }).length).toBeGreaterThan(0);
  });

  it("撤销成功后的重新读取失败只显示读取错误，不伪装成撤销失败", async () => {
    const bridge = mockBridge();
    bridge.listPermissionRules
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce({ ok: false, reasonCode: "readFailed" });
    await renderRules(bridge);
    const selected = ruleRow("Read(docs/guide.md)");
    fireEvent.click(within(selected).getByRole("button", { name: "撤销规则：仅限本项目中对 docs/guide.md 的读取" }));
    fireEvent.click(within(selected).getByRole("button", { name: "确认撤销：仅限本项目中对 docs/guide.md 的读取" }));
    await flush();
    expect(bridge.revokePermissionRule).toHaveBeenCalledWith("session-1", "allow-1");
    expect(screen.getByRole("status")).toHaveTextContent("已撤销，后续调用将重新判定");
    expect(screen.getByRole("alert")).toHaveTextContent("无法读取规则");
    expect(screen.queryByText("撤销失败")).toBeNull();
    expect(screen.queryByText("Read(docs/guide.md)", { exact: false })).toBeNull();
  });

  it("Esc 先取消撤销确认，再关闭列表并把焦点还给触发按钮", async () => {
    const bridge = mockBridge();
    const onBackToRequest = vi.fn();
    await renderRules(bridge, { onBackToRequest });
    const selected = ruleRow("Read(docs/guide.md)");
    const revoke = within(selected).getByRole("button", { name: "撤销规则：仅限本项目中对 docs/guide.md 的读取" });
    fireEvent.click(revoke);
    const confirm = within(selected).getByRole("button", { name: "确认撤销：仅限本项目中对 docs/guide.md 的读取" });
    confirm.focus();
    fireEvent.keyDown(confirm, { key: "Escape" });
    await flush();
    expect(onBackToRequest).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "撤销规则：仅限本项目中对 docs/guide.md 的读取" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "撤销规则：仅限本项目中对 docs/guide.md 的读取" }), { key: "Escape" });
    expect(onBackToRequest).toHaveBeenCalledTimes(1);
  });

  it("键盘可通过 Tab 和 Enter 打开并确认撤销", async () => {
    const bridge = mockBridge();
    await renderRules(bridge);
    const selected = ruleRow("Read(docs/guide.md)");
    const revoke = within(selected).getByRole("button", { name: "撤销规则：仅限本项目中对 docs/guide.md 的读取" });
    revoke.focus();
    fireEvent.keyDown(revoke, { key: "Enter" });
    fireEvent.click(revoke);
    await flush();
    expect(within(selected).getByRole("button", { name: "确认撤销：仅限本项目中对 docs/guide.md 的读取" })).toBeTruthy();
    const confirm = within(selected).getByRole("button", { name: "确认撤销：仅限本项目中对 docs/guide.md 的读取" });
    confirm.focus();
    fireEvent.keyDown(confirm, { key: "Enter" });
    fireEvent.click(confirm);
    await flush();
    expect(bridge.revokePermissionRule).toHaveBeenCalledWith("session-1", "allow-1");  });

  it("长规则和长路径完整展示并可换行", async () => {
    const bridge = mockBridge();
    const spec = `Read(${"nested/".repeat(40)}guide.md)`;
    bridge.listPermissionRules.mockResolvedValue(list([{ token: "long-1", kind: "allow", spec }]));
    await renderRules(bridge);
    const text = screen.getByText(`仅限本项目中对 ${spec.slice(5, -1)} 的读取`, { exact: false });
    expect(text.textContent).toContain(spec.slice(5, -1));
    expect(text.className).toContain("break-words");
    expect(screen.getByText(spec, { exact: false })).toBeTruthy();
  });
});
