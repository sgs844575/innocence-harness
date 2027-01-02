import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { SessionSearchChannels, type SessionSearchApi } from "../shared/sessionSearchIpc";

/** 每个主窗口文档独享一次检索。窗口重载也会释放旧游标和正在读取的资料。 */
export function registerSessionSearchIpc(owner: () => WebContents | undefined, create: () => SessionSearchApi) {
  const documents = new WeakMap<WebContents, { search?: SessionSearchApi }>();
  async function invoke<T>(event: IpcMainInvokeEvent, operation: (search: SessionSearchApi) => Promise<T>): Promise<T> {
    const { sender, senderFrame } = event;
    const valid = () => sender === owner() && !sender.isDestroyed() && !!senderFrame && senderFrame === sender.mainFrame;
    if (!valid()) throw new Error("Invalid message source");
    let doc = documents.get(sender);
    if (!doc) {
      const state: { search?: SessionSearchApi } = {};
      documents.set(sender, state);
      const release = () => {
        const search = state.search;
        state.search = undefined;
        void search?.cancelSessionSearch().catch(() => undefined);
      };
      sender.on("did-start-loading", release);
      sender.on("render-process-gone", release);
      sender.once("destroyed", () => {
        sender.off("did-start-loading", release);
        sender.off("render-process-gone", release);
        documents.delete(sender);
        release();
      });
      doc = state;
    }
    const search = doc.search ??= create();
    try {
      const result = await operation(search);
      if (valid() && doc.search === search) return result;
    } catch { /* 不将搜索词、路径、片段或读取异常传到日志。 */ }
    throw new Error("Session search unavailable");
  }
  const channels = SessionSearchChannels;
  ipcMain.handle(channels.searchSessions, (event, request) => invoke(event, (client) => client.searchSessions(request)));
  ipcMain.handle(channels.verifySearchHit, (event, query, hit) => invoke(event, (client) => client.verifySearchHit(query, hit)));
  ipcMain.handle(channels.cancelSessionSearch, (event) => invoke(event, (client) => client.cancelSessionSearch()));
}
