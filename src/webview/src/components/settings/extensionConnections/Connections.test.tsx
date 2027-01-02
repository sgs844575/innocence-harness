// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ConnectionPanelProps, ConnectionRow, ConnectionSession, ConnectionsSnapshot, ExtensionConnectionsApi,
} from "../../../../../shared/extensionConnectionsIpc";
import type { McpSettingsApi } from "../../../../../shared/mcpSettingsIpc";
import { createT } from "../../../lib/i18n";
import { McpPanel } from "../McpPanel";

afterEach(() => { cleanup(); vi.useRealTimers(); });

const first = { sessionId: "current-7F2A", createdAt: 5 };
const second = { sessionId: "notes-7F2A", createdAt: 7 };
const chat = { ...first, title: "Release", project: "studio" };
const other = { ...second, title: "Release", project: "notes" };
const row: ConnectionRow = {
  connectionId: "a", name: "doc-index", version: 1, state: "backoff", reason: "disconnected", transport: "http",
  source: "project", canRetry: true, users: 2, attempts: 2, changedAt: 1720000000000, nextRetryAt: 1720000004000,
  requests: [], recent: [{ at: 1720000000000, reason: "disconnected" }],
};
const target = { ...first, connectionId: row.connectionId };
const request = { sessionId: chat.sessionId, kind: "question" as const, requestId: "question", serial: 12 };
const online: ConnectionRow = {
  ...row, connectionId: "b", state: "on", canRetry: false, source: "plugin", plugin: "docs", reason: "ready",
  tools: 5, users: 1, transport: "sse", nextRetryAt: undefined, requests: [request],
};
function snapshot(revision = 1, rows = [row, online], selected: ConnectionSession | null = chat): ConnectionsSnapshot {
  return { revision, rows, selected, expired: false, sessions: [chat, other] };
}
function setup() {
  let emit!: (n: number) => void;
  const off = vi.fn();
  const order: string[] = [];
  const api = {
    listConnections: vi.fn<ExtensionConnectionsApi["listConnections"]>().mockImplementation(async () => {
      order.push("read"); return snapshot();
    }),
    onConnectionsChanged: vi.fn<ExtensionConnectionsApi["onConnectionsChanged"]>(cb => {
      order.push("listen"); emit = cb; return off;
    }),
    retryConnection: vi.fn<ExtensionConnectionsApi["retryConnection"]>().mockResolvedValue({ ok: true }),
    connectionWorkspace: vi.fn(async () => "/studio"),
  };
  const config: McpSettingsApi = {
    mcpSettingsWorkspaces: vi.fn(async () => [{ name: "studio", root: "/studio" }, { name: "studio", root: "/other/studio" }]),
    mcpSettingsList: vi.fn(async () => ({ "doc-index": { type: "stdio" as const, command: "private-command", args: ["secret"] } })),
    mcpSettingsSave: vi.fn(), mcpSettingsImport: vi.fn(),
  };
  const locate = vi.fn();
  const page = (props: ConnectionPanelProps = {}, lang = "en-US") => <McpPanel api={config} t={createT(lang)}
    {...{ connectionsApi: api, connectionSessionId: chat.sessionId, onConnectionRequest: locate, ...props }} />;
  return { page, config, api, order, off, locate, change: (version: number) => act(async () => emit(version)) };
}

const by = (id: string) => screen.getByTestId("connections-" + id);
const click = (id: string) => fireEvent.click(by(id));
const service = (id: string) => by("panel").querySelector<HTMLButtonElement>('[data-connection-id="' + id + '"]')!;
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });

it("默认配置保留检索范围和编辑，切入连接后才订阅读取，刷新不连接", async () => {
  const s = setup();
  render(s.page({}, "zh-CN"));
  await screen.findByText("doc-index");
  expect(s.order).toEqual([]);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "doc" } });
  by("config-tab").focus();
  press("End");
  await screen.findByText("等待重试");
  expect(s.order).toEqual(["listen", "read"]);
  expect(s.api.listConnections).toHaveBeenCalledExactlyOnceWith(chat.sessionId);
  expect(by("tab")).toHaveFocus();
  expect(document.body).not.toHaveTextContent(/secret|private-command/);
  fireEvent.click(service("a"));
  expect(screen.getByText(/影响共用它的 2 个会话/)).toBeVisible();
  click("refresh");
  await screen.findByText("状态已刷新，未重新连接。");
  expect(s.api.listConnections).toHaveBeenLastCalledWith(first);
  expect(s.api.retryConnection).not.toHaveBeenCalled();
  expect(service("a")).toHaveAttribute("aria-expanded", "true");
  by("tab").focus();
  press("ArrowLeft");
  expect(s.off).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("searchbox")).toHaveValue("doc");
  fireEvent.click(button("doc-index"));
  expect(screen.getByRole("textbox", { name: "命令" })).toHaveValue("private-command");
  expect(s.config.mcpSettingsSave).not.toHaveBeenCalled();
});

it("返回连接定位精确身份，服务同名不混用，原卡只转发当前会话的引用", async () => {
  const s = setup();
  const exact = { ...target, connectionId: online.connectionId };
  render(s.page({ connectionTarget: exact }));
  await screen.findByText("Go to request");
  expect(s.api.listConnections).toHaveBeenCalledExactlyOnceWith(first);
  expect(service("a")).toHaveAttribute("aria-expanded", "false");
  expect(service("b")).toHaveAttribute("aria-expanded", "true");
  expect(service("b")).toHaveFocus();
  expect(service("b")).toHaveTextContent(/Plugin · docs/);
  expect(document.body).not.toHaveTextContent("notes");
  fireEvent.click(button(/Go to request/));
  expect(s.locate).toHaveBeenCalledExactlyOnceWith(exact, request);
  expect(s.api.retryConnection).not.toHaveBeenCalled();
  expect(s.config.mcpSettingsSave).not.toHaveBeenCalled();
});

it("立即重试锁定已核实的连接版本，工具清单核实后再更新，未提供工具单独说明", async () => {
  const s = setup();
  let ready!: (result: { ok: boolean }) => void;
  s.api.retryConnection.mockReturnValueOnce(new Promise(resolve => { ready = resolve; }));
  render(s.page({ connectionTarget: target }));
  const retry = await screen.findByRole("button", { name: "Retry now" });
  expect(screen.getByText(/Tool calls are not replayed/)).toBeVisible();
  fireEvent.click(retry);
  expect(service("a")).toHaveFocus();
  expect(retry).toHaveAttribute("aria-disabled", "true");
  expect(retry).toHaveAttribute("tabindex", "-1");
  expect(fireEvent.mouseDown(retry, { detail: 2 })).toBe(false);
  fireEvent.click(retry, { detail: 2 });
  expect(service("a")).toHaveFocus();
  fireEvent.click(retry);
  expect(s.api.retryConnection).toHaveBeenCalledExactlyOnceWith({ ...target, version: 1 });
  s.api.listConnections.mockResolvedValueOnce(snapshot(2, [
    { ...row, version: 2, state: "working", reason: "checking", canRetry: false, tools: 7 },
  ]));
  await s.change(2);
  expect(service("a")).toHaveTextContent("Checking tools");
  expect(fireEvent.mouseDown(screen.getByRole("button", { name: "Checking tools" }), { detail: 2 })).toBe(false);
  expect(service("a")).toHaveFocus();
  expect(service("a")).not.toHaveTextContent("7 tools");
  expect(screen.queryByText("Retry now")).toBeNull();
  s.api.listConnections.mockResolvedValueOnce(snapshot(3, [
    { ...row, version: 3, state: "on", reason: "empty", tools: 0, canRetry: false },
  ]));
  await s.change(3);
  await act(async () => ready({ ok: true }));
  expect(service("a")).toHaveTextContent("No tools offered");
  expect(screen.getByText(/This service has no available tools/)).toBeVisible();
  expect(s.api.retryConnection).toHaveBeenCalledTimes(1);
});

it("没有当前会话时不猜，明确选择后才加载记录", async () => {
  const s = setup();
  s.api.listConnections.mockResolvedValueOnce(snapshot(1, [], null)).mockResolvedValueOnce(snapshot(1, [], other));
  render(s.page({ connectionSessionId: null }));
  click("tab");
  await screen.findByText("Choose a chat to view its connections");
  expect(s.api.listConnections).toHaveBeenCalledExactlyOnceWith(null);
  expect(by("refresh")).toBeDisabled();
  fireEvent.click(within(by("picker")).getByRole("button"));
  fireEvent.click(await screen.findByRole("button", { name: /notes ·/ }));
  await screen.findByText("No extension services in this chat");
  expect(s.api.listConnections).toHaveBeenLastCalledWith(second);
});

it("查看项目配置核实授权根，名称相同时只选中精确候选，不打开编辑器或写配置", async () => {
  const s = setup();
  s.api.listConnections.mockResolvedValue(snapshot(1, [
    { ...row, state: "off", reason: "disabled", users: 0, canRetry: false },
  ]));
  s.api.connectionWorkspace.mockResolvedValue("/other/studio");
  render(s.page());
  await screen.findByText("doc-index");
  click("tab");
  fireEvent.click(await screen.findByRole("button", { name: /doc-index/ }));
  expect(screen.queryByText("Retry now")).toBeNull();
  fireEvent.click(button("View configuration"));
  await waitFor(() => expect(s.config.mcpSettingsList).toHaveBeenLastCalledWith("/other/studio"));
  expect(s.api.connectionWorkspace).toHaveBeenCalledExactlyOnceWith(target);
  expect(screen.getByRole("searchbox")).toHaveValue("doc-index");
  expect(button("doc-index")).toHaveFocus();
  expect(s.config.mcpSettingsSave).not.toHaveBeenCalled();
});

it("没有可见会话或主机读取失败时仅可重读，响应不泄漏原始异常", async () => {
  const s = setup();
  s.api.listConnections.mockRejectedValueOnce(new Error("private-secret"))
    .mockResolvedValueOnce({ ...snapshot(1, [], null), sessions: [] });
  render(s.page({ connectionSessionId: null }));
  click("tab");
  expect(await screen.findByRole("alert")).toHaveTextContent("Trying again only checks the status.");
  expect(document.body).not.toHaveTextContent("private-secret");
  fireEvent.click(button("Try again"));
  await screen.findByText("No chats to show");
  expect(within(by("picker")).getByRole("button")).toBeDisabled();
  expect(by("refresh")).toBeDisabled();
  expect(s.api.retryConnection).not.toHaveBeenCalled();
  expect(s.api.listConnections.mock.calls).toEqual([[null], [null]]);
});

it("倒计时只按预计时刻更新，到期及切页不主动重连或重发工具", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(1720000000000);
  const s = setup();
  await act(async () => { render(s.page({ connectionTarget: target })); });
  expect(service("a")).toHaveTextContent("Retry in 4s");
  expect(screen.getAllByRole("timer").every(el => el.getAttribute("aria-live") === "off")).toBe(true);
  await act(async () => vi.advanceTimersByTime(1000));
  expect(service("a")).toHaveTextContent("Retry in 3s");
  await act(async () => vi.advanceTimersByTime(3000));
  expect(service("a")).toHaveTextContent("Waiting for an update");
  expect(s.api.listConnections).toHaveBeenCalledTimes(1);
  expect(s.api.retryConnection).not.toHaveBeenCalled();
  const next = { ...row, version: 2, nextRetryAt: Date.now() + 16000 };
  s.api.listConnections.mockResolvedValue(snapshot(2, [next]));
  await s.change(2);
  expect(service("a")).toHaveTextContent("Retry in 16s");
  click("config-tab");
  expect(vi.getTimerCount()).toEqual(0);
  s.api.listConnections.mockResolvedValue(snapshot(3, [{ ...next, state: "on", reason: "ready", tools: 3, canRetry: false }]));
  await act(async () => { click("tab"); });
  expect(service("a")).toHaveTextContent("3 tools");
  expect(screen.queryByText("Retry now")).toBeNull();
});

it("同号提问更新只用实际引用，账号逐次确认只允许回原卡，撤卡后不抢其他位置焦点", async () => {
  const s = setup();
  const authorization = { ...request, serial: 13, kind: "authorization" as const };
  const auth: ConnectionRow = {
    ...online, state: "auth", reason: "authorizing", requests: [
      authorization, request, { ...authorization, sessionId: "other", serial: 15 },
    ],
  };
  s.api.listConnections.mockResolvedValueOnce(snapshot(1, [auth]));
  const link = { ...target, connectionId: auth.connectionId };
  render(s.page({ connectionTarget: link }));
  const original = await screen.findByRole("button", { name: /Go to request · Account access · R13/ });
  expect(screen.getAllByText("Go to request")).toHaveLength(1);
  expect(screen.getByText(/Confirm in the original chat/)).toBeVisible();
  fireEvent.click(original);
  expect(s.locate).toHaveBeenCalledExactlyOnceWith(link, authorization);
  const replacement = { ...request, serial: 42 };
  s.api.listConnections.mockResolvedValueOnce(snapshot(2, [{ ...online, requests: [replacement] }]));
  await s.change(2);
  fireEvent.click(original);
  expect(s.locate).toHaveBeenCalledTimes(1);
  fireEvent.click(button(/Question · R42/));
  expect(s.locate).toHaveBeenLastCalledWith(link, replacement);
  by("refresh").focus();
  s.api.listConnections.mockResolvedValueOnce(snapshot(3, [{ ...online, requests: [] }]));
  await s.change(3);
  expect(screen.queryByText("Go to request")).toBeNull();
  expect(by("refresh")).toHaveFocus();
});

it("同会话同名同来源服务按有证据的路由区分，旧实例被替代后不冒认新连接", async () => {
  const s = setup();
  const same = { ...row, connectionId: "another", routeId: "two" };
  s.api.listConnections.mockResolvedValueOnce(snapshot(1, [{ ...row, routeId: "one" }, same]));
  render(s.page({ connectionTarget: target }));
  await screen.findByText("Retry now");
  expect(service("a")).toHaveAccessibleName(/Route one/);
  expect(service("another")).toHaveAccessibleName(/Route two/);
  service("a").focus();
  s.api.listConnections.mockResolvedValueOnce(snapshot(2, [same]));
  await s.change(2);
  expect(screen.getByRole("status")).toHaveTextContent("The original connection is no longer available.");
  expect(service("another")).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Retry now")).toBeNull();
  expect(by("refresh")).toHaveFocus();
});

it("项目身份不再可核时留在服务详情，不跳用户配置，也不按同名项目猜测", async () => {
  const s = setup();
  s.api.listConnections.mockResolvedValueOnce(snapshot(1, [{ ...row, state: "idle", reason: "stale", canRetry: false }]));
  s.api.connectionWorkspace.mockResolvedValueOnce("/not-authorized/studio");
  render(s.page({ connectionTarget: target }));
  fireEvent.click(await screen.findByRole("button", { name: "View configuration" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not verify this service’s settings.");
  expect(by("tab")).toHaveAttribute("aria-selected", "true");
  expect(s.config.mcpSettingsList).not.toHaveBeenCalledWith("/not-authorized/studio");
  expect(s.api.retryConnection).not.toHaveBeenCalled();
});

it("会话失效时撤下所有入口，返回同号但创建时间不同的会话仍要按新身份选择", async () => {
  const s = setup();
  render(s.page({ connectionTarget: target }));
  await screen.findByText("Retry now");
  const changed = { ...chat, createdAt: 99 };
  s.api.listConnections.mockResolvedValueOnce({ ...snapshot(2, [], null), expired: true, sessions: [changed] });
  await s.change(2);
  expect(screen.getByText("This chat is unavailable")).toBeVisible();
  expect(screen.queryByText("Retry now")).toBeNull();
  expect(service("a")).toBeNull();
  const menu = within(by("picker")).getByRole("button");
  menu.focus();
  press("ArrowDown");
  const option = await screen.findByRole("button", { name: /studio ·/ });
  expect(option).not.toHaveTextContent("Current chat");
  s.api.listConnections.mockResolvedValueOnce({ ...snapshot(2, [row], changed), sessions: [changed] });
  fireEvent.click(option);
  await screen.findByText("Retry scheduled");
  expect(s.api.listConnections).toHaveBeenLastCalledWith({ sessionId: chat.sessionId, createdAt: 99 });
  expect(service("a")).toHaveAttribute("aria-expanded", "false");
});

it("切出配置再回到编辑器，原检索、编辑和失败草稿仍保留", async () => {
  const s = setup();
  vi.mocked(s.config.mcpSettingsSave).mockRejectedValueOnce(new Error("save failed"));
  render(s.page({}, "zh-CN"));
  await screen.findByText("doc-index");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "doc" } });
  click("tab");
  await screen.findByText("等待重试");
  click("config-tab");
  fireEvent.click(button("doc-index"));
  fireEvent.change(screen.getByRole("textbox", { name: "命令" }), { target: { value: "updated-command" } });
  fireEvent.click(button("保存"));
  expect(await screen.findByRole("alert")).toHaveTextContent("save failed");
  expect(screen.getByRole("textbox", { name: "命令" })).toHaveValue("updated-command");
  fireEvent.click(button("取消"));
  expect(screen.getByRole("searchbox")).toHaveValue("doc");
  expect(s.api.retryConnection).not.toHaveBeenCalled();
});

it("重试异常保留原条目，拒绝回显异常内容，后续授权变化不能再次显示重试", async () => {
  const s = setup();
  s.api.retryConnection.mockRejectedValueOnce(new Error("private exception"));
  render(s.page({ connectionTarget: target }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry now" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not confirm the retry");
  expect(document.body).not.toHaveTextContent("private exception");
  expect(service("a")).toHaveAttribute("aria-expanded", "true");
  s.api.listConnections.mockResolvedValueOnce(snapshot(2, [
    { ...row, state: "failure", reason: "unauthorized", canRetry: false, version: 3 },
  ]));
  await s.change(2);
  expect(screen.queryByText("Retry now")).toBeNull();
  expect(screen.getByText(/Sign-in did not finish/)).toBeVisible();
});

it("当前会话被删除后立刻清空旧状态，失效提示与初次未选择分开，旧请求不再可用", async () => {
  const s = setup();
  const view = render(s.page());
  click("tab");
  await screen.findByText("Retry scheduled");
  fireEvent.click(service("b"));
  const link = button(/Go to request/);
  link.focus();
  s.api.listConnections.mockResolvedValueOnce({ ...snapshot(2, [], null), sessions: [other] });
  view.rerender(s.page({ connectionSessionId: null }));
  await screen.findByText("This chat is unavailable");
  expect(service("b")).toBeNull();
  expect(within(by("picker")).getByRole("button")).toHaveFocus();
  fireEvent.click(link);
  expect(s.locate).not.toHaveBeenCalled();
  expect(s.api.listConnections).toHaveBeenLastCalledWith(null);
});

it("在原请求等待时来源撤回，回焦原服务，旧按钮失效且连接摘要不显示被拒绝的正文", async () => {
  const s = setup();
  render(s.page({ connectionTarget: { ...target, connectionId: online.connectionId } }));
  const jump = await screen.findByRole("button", { name: /Question · R12/ });
  jump.focus();
  const sensitive = { ...online, reason: "unsafe" as const, requests: [], text: "private-answer", command: "private-executable" };
  s.api.listConnections.mockResolvedValueOnce(snapshot(2, [sensitive]));
  await s.change(2);
  expect(service("b")).toHaveFocus();
  expect(screen.getByText(/The service asked for sensitive credentials/)).toBeVisible();
  expect(by("panel").innerHTML).not.toMatch(/private-answer|private-executable/);
  fireEvent.click(jump);
  expect(s.locate).not.toHaveBeenCalled();
});

it("返回目标已替换时不可自动展开同名连接，新的有效目标可明确重定位", async () => {
  const s = setup();
  const view = render(s.page());
  await screen.findByText("doc-index");
  const gone = { ...target, connectionId: "old-id" };
  view.rerender(s.page({ connectionTarget: gone }));
  await screen.findByText(/original connection is no longer/);
  expect(service("a")).toHaveAttribute("aria-expanded", "false");
  expect(service("b")).toHaveAttribute("aria-expanded", "false");
  view.rerender(s.page({ connectionTarget: target }));
  await screen.findByText("Retry now");
  expect(service("a")).toHaveFocus();
  expect(service("a")).toHaveAttribute("aria-expanded", "true");
  press("Escape");
  expect(service("a")).toHaveAttribute("aria-expanded", "false");
  expect(service("a")).toHaveFocus();
});
