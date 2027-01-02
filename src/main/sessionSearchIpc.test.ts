import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { describe, it, expect, vi } from "vitest";
import { SessionSearchChannels as channels } from "../shared/sessionSearchIpc";
import { registerSessionSearchIpc } from "./sessionSearchIpc";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => Promise<unknown>>());
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, action: (...args: unknown[]) => Promise<unknown>) => handlers.set(name, action) } }));

function setup() {
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false, mainFrame: {} });
  const event = { sender, senderFrame: sender.mainFrame };
  const search = {
    searchSessions: vi.fn(async () => ({ hits: [], partial: false })),
    cancelSessionSearch: vi.fn(async () => undefined),
    verifySearchHit: vi.fn(async () => null),
  };
  const factory = vi.fn(() => ({ ...search }));
  registerSessionSearchIpc(() => sender as unknown as WebContents, factory);
  return { sender, event, search, factory, find: handlers.get(channels.searchSessions)! };
}

describe("local search access", () => {
  it("refuses other windows and frames before touching history", async () => {
    const { event, find, factory } = setup();
    await expect(find({ ...event, sender: {} })).rejects.toThrow("Invalid message source");
    await expect(find({ ...event, senderFrame: {} })).rejects.toThrow("Invalid message source");
    expect(factory).not.toHaveBeenCalled();
  });

  it("discards outstanding reads when the owner reloads or disappears", async () => {
    const { event, sender, search, factory, find } = setup();
    const pending = find(event, { query: "fragment" });
    sender.emit("did-start-loading");
    await expect(pending).rejects.toThrow("Session search unavailable");
    expect(search.cancelSessionSearch).toHaveBeenCalledOnce();
    await find(event, { query: "new" });
    await handlers.get(channels.verifySearchHit)!(event, "new", {});
    expect(factory).toHaveBeenCalledTimes(2);
    sender.emit("destroyed");
    expect(search.cancelSessionSearch).toHaveBeenCalledTimes(2);
    expect(sender.listenerCount("did-start-loading")).toBe(0);
  });

  it("keeps errors free of query text and filesystem details", async () => {
    const { event, search, find } = setup();
    search.searchSessions.mockRejectedValueOnce(new Error("private text"));
    await expect(find(event, {})).rejects.toThrow(/^Session search unavailable$/);
  });
});
