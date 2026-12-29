import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { cancelGeneration, startGeneration } from "./automationGeneration";

const windowPort = () => new EventEmitter() as unknown as WebContents;

it.each(["cancel", "destroyed", "render-process-gone", "did-start-navigation"])(
  "生成仍未返回时 %s 撤销信号并释放监听，不串到同名窗口请求", async (event) => {
    const win = windowPort();
    const second = windowPort();
    const run = vi.fn((_signal: AbortSignal) => new Promise<string>(() => {}));
    const pending = startGeneration(win, "one", run);
    await expect(startGeneration(win, "one", run)).rejects.toThrow();
    const signal = run.mock.calls[0][0];
    cancelGeneration(second, "one");
    cancelGeneration(win, "another");
    win.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    win.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    expect(signal.aborted).toBe(false);
    if (event === "cancel") cancelGeneration(win, "one");
    else win.emit(event, { isMainFrame: true, isSameDocument: false });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(signal.aborted).toBe(true);
    expect(win.eventNames()).toHaveLength(0);
    expect(await startGeneration(win, "one", async () => "fresh")).toBe("fresh");
    expect(win.eventNames()).toHaveLength(0);
  },
);

it("请求结束或同步报错都允许下次使用该编号，不转交已取消的回执", async () => {
  const win = windowPort();
  await expect(startGeneration(win, "two", () => { throw Error("invalid"); })).rejects.toThrow();
  expect(win.eventNames()).toHaveLength(0);
  const stale = startGeneration(win, "two", async () => "stale");
  cancelGeneration(win, "two");
  await expect(stale).rejects.toMatchObject({ name: "AbortError" });
  expect(win.eventNames()).toHaveLength(0);
  for (const id of ["", " ", "x".repeat(129)]) await expect(startGeneration(win, id, async () => {})).rejects.toThrow();
});
