import type { BrowserWindow, WebContents } from "electron";
import { AutomationIpcChannels } from "../shared/automationIpc";

type Intent = "close" | "quit" | "reload" | "forceReload";
interface Draft {
  frame: WebContents["mainFrame"];
  requests: Map<Intent, { id: number; proceed(): void }>;
}

let nextRequest = 0;
const drafts = new WeakMap<WebContents, Draft>();

/** 只登记当前窗口编辑器的存在，需求、动作和草稿原文均不跨进程传递。 */
export function watchAutomationDraft(owner: WebContents, active: boolean) {
  if (active === true) drafts.set(owner, { frame: owner.mainFrame, requests: new Map() });
  else if (active === false) drafts.delete(owner);
  else throw new Error("Invalid draft state");
}

/** 在开始释放服务前询问。隐藏到托盘不丢失草稿，不需要打断用户。 */
export function deferAutomationClose(win: BrowserWindow | undefined, intent: Intent, proceed: () => void): boolean {
  if (!win || win.isDestroyed()) return false;
  const owner = win.webContents;
  const draft = drafts.get(owner);
  if (!draft || owner.isDestroyed() || owner.isCrashed() || draft.frame !== owner.mainFrame) return false;
  const request = draft.requests.get(intent) ?? { id: ++nextRequest, proceed };
  draft.requests.set(intent, request);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  owner.send(AutomationIpcChannels.automationCloseRequested, request.id);
  return true;
}

export function confirmAutomationClose(owner: WebContents, id: number) {
  const draft = drafts.get(owner);
  if (!draft || draft.frame !== owner.mainFrame) return;
  const request = [...draft.requests.values()].find((item) => item.id === id);
  if (!request) return;
  drafts.delete(owner);
  request.proceed();
}
