import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { IPC } from "../shared/ipc";
import type { BudgetPolicy, BudgetTarget, BudgetUpdateRequest } from "../shared/budgetIpc";
import type { BackgroundJobsFacade } from "./backgroundJobs";
import type { BudgetHost } from "./budgetHost";

/** 预算阈值只经当前主窗口设置。后台作业如果带初始限额，须在调用前成功保存。 */
export function registerBudgetIpc(
  owner: () => WebContents | undefined,
  budgets: () => Pick<BudgetHost, "get" | "update" | "available">,
  jobs: () => BackgroundJobsFacade,
) {
  function check({ sender, senderFrame }: IpcMainInvokeEvent) {
    if (!senderFrame || sender !== owner() || sender.isDestroyed() || sender.mainFrame !== senderFrame) {
      throw new Error("Invalid message source");
    }
  }
  ipcMain.handle(IPC.getBudget, (event, target: BudgetTarget) => {
    check(event);
    return budgets().get(target);
  });
  ipcMain.handle(IPC.updateBudget, (event, input: BudgetUpdateRequest) => {
    check(event);
    return budgets().update(input);
  });
  ipcMain.handle(IPC.backgroundStart, async (event, prompt: string, options?: { workspaceRoot?: string; budget?: BudgetPolicy }) => {
    check(event);
    try {
      if (!budgets().available()) throw new Error();
      return await jobs().start(prompt, options);
    } catch {
      throw new Error("Unable to start background job");
    }
  });
}
