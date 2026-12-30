import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent, type WebContents, type WebContentsDidStartNavigationEventParams } from "electron";
import { instructionChannels as channels, type InstructionSessionRef } from "../../shared/workspaceInstructionsIpc";
import type { InstructionClient, InstructionHost } from "./host";

function selection(value: unknown): value is InstructionSessionRef {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2) return false;
  const { sessionId, createdAt } = value as InstructionSessionRef;
  return typeof sessionId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) &&
    Number.isSafeInteger(createdAt) && createdAt >= 0;
}
const token = (s: unknown): s is string => typeof s === "string" &&
  /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(s);

export function registerInstructionIpc(
  window: () => BrowserWindow | null | undefined,
  service: () => InstructionHost,
): void {
  const documents = new WeakMap<WebContents, object>();
  function client({ sender, senderFrame }: IpcMainInvokeEvent): InstructionClient {
    const owner = window();
    const valid = () => !!owner && owner === window() && !owner.isDestroyed() && !!sender && sender === owner.webContents &&
      !sender.isDestroyed() && !!senderFrame && sender.mainFrame === senderFrame;
    if (!valid()) throw new Error("Invalid message source");
    if (!documents.has(sender)) {
      documents.set(sender, {});
      const retire = () => {
        service().invalidate(documents.get(sender)!);
        documents.set(sender, {});
      };
      const navigation = (event: WebContentsDidStartNavigationEventParams) => {
        if (event.isMainFrame && !event.isSameDocument) retire();
      };
      sender.on("did-start-navigation", navigation);
      sender.on("render-process-gone", retire);
      sender.once("destroyed", () => {
        sender.off("did-start-navigation", navigation);
        sender.off("render-process-gone", retire);
        service().invalidate(documents.get(sender)!);
        documents.delete(sender);
      });
    }
    const document = documents.get(sender)!;
    return {
      document,
      current: () => valid() && documents.get(sender) === document,
      async pick(defaultPath) {
        if (!valid() || !owner) return null;
        const result = await dialog.showOpenDialog(owner, { defaultPath, properties: ["openFile"] });
        return !result.canceled && result.filePaths.length === 1 && valid() ? result.filePaths[0] : null;
      },
    };
  }

  function handle(channel: string, run: (service: InstructionHost, caller: InstructionClient, values: unknown[]) => unknown) {
    ipcMain.handle(channel, async (event, ...args) => {
      const caller = client(event);
      try {
        const response = await run(service(), caller, args);
        if (response === undefined || !caller.current()) throw new Error();
        return response;
      } catch { throw new Error("Instructions unavailable"); }
    });
  }
  handle(channels.instructionSessions, (host, _client, args) => !args.length ? host.sessions() : undefined);
  handle(channels.readInstructions, (host, client, args) => {
    const [ref, mode] = args;
    if (args.length === 2 && selection(ref) && (mode === "actual" || mode === "preview"))
      return host.read(client, ref, mode);
  });
  handle(channels.instructionSources, (host, client, args) => {
    if (args.length === 1 && token(args[0])) return host.sources(client, args[0]);
  });
  handle(channels.pickInstructionFile, (host, client, args) => {
    if (args.length === 1 && token(args[0])) return host.pick(client, args[0]);
  });
  handle(channels.previewInstructionImport, (host, client, args) => {
    if (args.length === 2 && token(args[0]) && token(args[1])) return host.prepare(client, args[0], args[1]);
  });
  handle(channels.decideInstructionImport, (host, client, args) => {
    const [ticket, decision] = args;
    if (args.length === 2 && token(ticket) && (decision === "confirm" || decision === "cancel"))
      return host.decide(client, ticket, decision);
  });
}
