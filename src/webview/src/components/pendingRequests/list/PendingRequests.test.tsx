// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PendingRequestItem } from "../../../../../shared/pendingRequestsIpc";
import { createT } from "../../../lib/i18n";
import { PendingRequestsEntry } from "./PendingRequestsEntry";
import { PendingRequestsDialog } from "./PendingRequestsDialog";
import type { usePendingList } from "./usePendingList";

const t = createT("zh-CN");
const a: PendingRequestItem = {
  serial: 1, requestId: "private-request", sessionId: "one-7F2A", title: "发布前检查",
  source: "main", project: "studio", kind: "permission", surface: "chat", archived: false,
};
const b: PendingRequestItem = { ...a, serial: 2, requestId: "second" };
const c: PendingRequestItem = { ...a, serial: 3, requestId: "third", sessionId: "two-7F2A",
  kind: "question", source: "subagent", childId: "Agent-1" };
const state = (items = [a, b, c], phase: ReturnType<typeof usePendingList>["phase"] = "ready") =>
  ({ phase, snapshot: { items, revision: 5 }, refresh: vi.fn() });
const row = (serial: number) => document.querySelector<HTMLButtonElement>('button[data-request-serial="' + serial + '"]')!;
const key = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
function setup() {
  const props = { state: state(), t, onClose: vi.fn(), onLocate: vi.fn() };
  const view = render(<PendingRequestsDialog {...props} />);
  return { ...props, ...view,
    update: (input: Partial<Parameters<typeof PendingRequestsDialog>[0]>) => view.rerender(<PendingRequestsDialog {...props} {...input} />) };
}
afterEach(cleanup);

it("常驻入口保留总数，零项无徽标，失败和加载不当作零项", () => {
  const onOpen = vi.fn();
  const entry = (s: ReturnType<typeof state>, compact = false) => <PendingRequestsEntry t={t} state={s} onOpen={onOpen} compact={compact} />;
  const view = render(entry(state()));
  const button = screen.getByRole("button", { name: "需要你 · 3 项待处理" });
  expect(button).toHaveAttribute("data-pending-entry");
  fireEvent.click(button);
  expect(onOpen).toHaveBeenCalledOnce();
  view.rerender(entry(state([]), true));
  expect(button).toHaveAccessibleName("需要你 · 0 项待处理");
  expect(button).not.toHaveTextContent("0");
  view.rerender(entry(state([], "loading")));
  expect(button).toHaveAccessibleName("需要你 · 正在读取");
  view.rerender(entry(state([a], "failed")));
  expect(button).toHaveAccessibleName("需要你 · 读取失败");
  view.rerender(entry(state([], "unavailable")));
  expect(screen.queryByRole("button")).toBeNull();
});

it("初始容器焦点，方向键逐项定位，不绘制请求原文或完整请求编号", () => {
  const view = setup();
  const dialog = screen.getByRole("dialog", { name: "需要你" });
  expect(dialog).toHaveFocus();
  expect(dialog).toHaveAttribute("data-pending-requests");
  expect(within(dialog).getAllByRole("listitem")).toHaveLength(3);
  expect(dialog.innerHTML).not.toContain("private-request");
  expect(row(1)).toHaveTextContent("R01");
  expect(row(3)).toHaveAccessibleName(/子代理 · Agent-1/);
  expect(row(1).querySelector("code")?.textContent).not.toEqual(row(3).querySelector("code")?.textContent);
  key("ArrowDown"); expect(row(1)).toHaveFocus();
  key("ArrowUp"); expect(row(3)).toHaveFocus();
  key("Home"); expect(row(1)).toHaveFocus();
  key("End"); expect(row(3)).toHaveFocus();
  key("ArrowUp"); expect(row(2)).toHaveFocus();
  fireEvent.click(row(2));
  expect(view.onLocate).toHaveBeenCalledExactlyOnceWith(b);
  view.update({ locating: b });
  expect(dialog).toHaveFocus();
  expect(row(2)).toHaveAttribute("aria-busy", "true");
  expect(row(1)).toBeDisabled();
  fireEvent.click(row(1));
  expect(view.onLocate).toHaveBeenCalledOnce();
  key("Escape");
  expect(view.onClose).toHaveBeenCalledOnce();
});

it("新增不抢焦，缩减后按位置回焦，归零显示已处理完毕", () => {
  const s = setup();
  row(2).focus();
  s.update({ state: state([a, b, c, { ...b, serial: 4 }]) });
  expect(row(2)).toHaveFocus();
  s.update({ state: state([a, c]) });
  expect(row(3)).toHaveFocus();
  s.update({ state: state([]) });
  expect(screen.getByRole("dialog")).toHaveFocus();
  expect(screen.getByText("当前请求已处理完毕")).toBeVisible();
  expect(s.onLocate).not.toHaveBeenCalled();
});

it("重试只用原请求，失效时不代点其他同名行", () => {
  const s = setup();
  fireEvent.click(row(2));
  s.update({ locating: b });
  s.update({ error: "unavailable" });
  const retry = screen.getByRole("button", { name: "重新定位" });
  expect(retry).toHaveFocus();
  fireEvent.click(retry);
  expect(s.onLocate).toHaveBeenLastCalledWith(b);
  s.update({ state: state([a, c]), error: "expired" });
  expect(screen.queryByRole("button", { name: "重新定位" })).toBeNull();
  expect(screen.getByText(/已失效/)).toBeVisible();
});

it("读取错误与空清单分开，遮罩关闭时归还焦点", async () => {
  const trigger = document.createElement("button");
  document.body.append(trigger);
  trigger.focus();
  const s = setup();
  const failed = state([a], "failed");
  s.update({ state: failed });
  expect(screen.queryByRole("listitem")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(failed.refresh).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByTestId("pending-overlay"));
  expect(s.onClose).toHaveBeenCalledOnce();
  s.unmount();
  await waitFor(() => expect(trigger).toHaveFocus());
  trigger.remove();
});

it("首次加载不误报新增项，账户授权行只执行原卡定位，未知来源不补猜", () => {
  const onLocate = vi.fn();
  const card: PendingRequestItem = {
    ...a, source: "unknown", surface: "aux", kind: "authorization", project: undefined, title: "Access",
  };
  const props = { t: createT("en-US"), onLocate, onClose: vi.fn() };
  const view = render(<PendingRequestsDialog {...props} state={state([], "loading")} />);
  expect(screen.getByRole("status")).toHaveTextContent("Loading requests");
  view.rerender(<PendingRequestsDialog {...props} state={state([card])} />);
  expect(screen.queryByText("A new request needs you.")).toBeNull();
  expect(row(1)).toHaveAccessibleName("Go to request · Account access · R01 · Access · No project · Side chat · Unknown source");
  expect(row(1).querySelector("code")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
  fireEvent.click(row(1), { detail: 2 });
  expect(onLocate).not.toHaveBeenCalled();
  fireEvent.click(row(1));
  expect(onLocate).toHaveBeenCalledExactlyOnceWith(card);
});

it("已归档时定位只提示手动恢复，焦点回到原行", () => {
  const s = setup();
  const archived = { ...c, archived: true };
  s.update({ state: state([a, b, archived]) });
  expect(row(3)).toHaveAccessibleName(/已归档/);
  fireEvent.click(row(3));
  s.update({ locating: archived });
  s.update({ error: "archived", state: state([a, b, archived]) });
  expect(screen.getByRole("status")).toHaveTextContent(/手动恢复/);
  expect(row(3)).toHaveFocus();
  expect(s.onClose).not.toHaveBeenCalled();
});

it("重开后依据精确身份重试，序号或请求编号已变时只显示失效", () => {
  const view = setup();
  view.update({ error: "unavailable", failedRef: b });
  expect(screen.getByRole("button", { name: "重新定位" })).toHaveFocus();
  view.update({ error: "unavailable", failedRef: b, state: state([a, { ...b, requestId: "different" }, c]) });
  expect(screen.queryByRole("button", { name: "重新定位" })).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent(/已失效/);
  expect(view.onLocate).not.toHaveBeenCalled();
});

it("定位成功导致的卸载不会抢走原卡焦点", async () => {
  const origin = document.createElement("button");
  const card = document.createElement("div");
  card.tabIndex = -1;
  document.body.append(origin, card);
  origin.focus();
  const s = setup();
  fireEvent.click(row(1));
  s.update({ locating: a });
  s.unmount();
  card.focus();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(card).toHaveFocus();
  expect(s.onClose).not.toHaveBeenCalled();
  origin.remove();
  card.remove();
});
