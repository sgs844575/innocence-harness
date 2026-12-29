// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TaskChangesResponse, TaskUiEvent } from "../../../../../shared/taskIpc";
import { automationHistoryZhCN } from "../../../lib/automationHistoryI18n";
import { AutomationTaskReview } from "./AutomationTaskReview";

const t = (key: string) => (automationHistoryZhCN as Record<string, string>)[key] ?? key;
const location = { kind: "task", taskId: "job", sessionId: "chat", routeId: "branch" } as const;
const task = { ...location, activeRouteId: "branch", version: "1" };
const changes: TaskChangesResponse = {
  changedFiles: ["src/entry.ts", "image.png"],
  hunks: [
    { path: "src/entry.ts", ref: "text", status: "pending", before: "old\n", after: "new\n", context: ["hidden"] },
    { path: "image.png", ref: "binary", status: "accepted", before: "", after: "", context: [],
      fileChange: { reason: "binary", beforeHash: null, afterHash: "private hash" } },
  ],
};
const getTask = vi.fn();
const load = vi.fn();
const unsubscribe = vi.fn();
const mutation = vi.fn();
let event: (event: TaskUiEvent) => void;

beforeEach(() => {
  vi.clearAllMocks();
  getTask.mockReset().mockResolvedValue(task);
  load.mockReset().mockResolvedValue(changes);
  vi.stubGlobal("innocencecodeTask", {
    getTask, changes: load, review: mutation, restore: mutation, applyAccepted: mutation,
    onTaskEvent(listener: typeof event) { event = listener; return unsubscribe; },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("仅在前后两次任务身份核对成功后展示完整路由差异，文件展开只读", async () => {
  const view = render(<AutomationTaskReview t={t} location={location} />);
  const first = await screen.findByRole("button", { name: "src/entry.ts" });
  expect(first).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText(/无法单独归属本轮/)).toBeVisible();
  expect(screen.getByText(/old/)).toBeVisible();
  expect(screen.getByText(/new/)).toBeVisible();
  expect(screen.queryByText(/hidden|private hash/)).toBeNull();
  expect(getTask).toHaveBeenCalledTimes(2);
  expect(getTask).toHaveBeenCalledWith({ taskId: "job" });
  expect(load).toHaveBeenCalledExactlyOnceWith({ taskId: "job", routeId: "branch" });
  fireEvent.click(first);
  expect(first).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(screen.getByRole("button", { name: "image.png" }));
  expect(screen.getByText(/二进制文件/)).toBeVisible();
  expect(mutation).not.toHaveBeenCalled();
  view.unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("空记录、缺少区块、路径变化和读取失败有不同反馈，刷新不会泄露错误", async () => {
  load.mockRejectedValueOnce(new Error("private path"))
    .mockResolvedValueOnce({ changedFiles: [], hunks: [] })
    .mockResolvedValueOnce({ changedFiles: ["missing.ts"], hunks: [] });
  render(<AutomationTaskReview t={t} location={location} />);
  fireEvent.click(await screen.findByRole("button", { name: "重试" }));
  await screen.findByText("当前任务路由没有文件变更。");
  expect(screen.queryByText(/private/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "刷新任务变更" }));
  await screen.findByText("部分文件缺少可核实的差异。");
  expect(screen.queryByText("当前任务路由没有文件变更。")).toBeNull();
  getTask.mockResolvedValueOnce(task).mockResolvedValueOnce({ ...task, activeRouteId: "other" });
  fireEvent.click(screen.getByRole("button", { name: "刷新任务变更" }));
  expect(await screen.findByText(/任务或路由已改变/)).toBeVisible();
  expect(screen.queryByText("src/entry.ts")).toBeNull();
});

it("任务桥暂不可用时可以重新读取，桥恢复后仍核对同一目标", async () => {
  vi.stubGlobal("innocencecodeTask", undefined);
  render(<AutomationTaskReview t={t} location={location} />);
  await screen.findByText("无法读取任务变更，请重试。");
  vi.stubGlobal("innocencecodeTask", { getTask, changes: load });
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByText("src/entry.ts")).toBeVisible();
  expect(getTask).toHaveBeenCalledTimes(2);
});

it("任务切换废弃旧响应，收到其他任务事件不刷新，当前任务路由变化立即隐藏旧结果", async () => {
  let resolve!: (value: TaskChangesResponse) => void;
  load.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  const view = render(<AutomationTaskReview t={t} location={location} />);
  await waitFor(() => expect(load).toHaveBeenCalledOnce());
  const fresh = { ...location, taskId: "new" };
  getTask.mockResolvedValue({ ...task, taskId: "new" });
  load.mockResolvedValue({ changedFiles: [], hunks: [] });
  view.rerender(<AutomationTaskReview t={t} location={fresh} />);
  await screen.findByText("当前任务路由没有文件变更。");
  await act(async () => resolve(changes));
  expect(screen.queryByText("src/entry.ts")).toBeNull();
  act(() => event({ ...location, kind: "turnCommitted" }));
  expect(load).toHaveBeenCalledTimes(2);
  getTask.mockResolvedValue({ ...task, taskId: "new", activeRouteId: "changed" });
  act(() => event({ ...fresh, kind: "activeRouteChanged", routeId: "changed" }));
  expect(await screen.findByText(/任务或路由已改变/)).toBeVisible();
  expect(load).toHaveBeenCalledTimes(2);
});
