import fs, { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatPermissionEvent } from "../shared/ipc";
import { createPermissionActions, type PendingPermissionRegistry } from "./permissionActions";

let root: string;
let configFile: string;
let pending: PendingPermissionRegistry;
let actions: ReturnType<typeof createPermissionActions>;
const publish = vi.fn();

function request(requestId = "request-1"): ChatPermissionEvent {
  return {
    sessionId: "session-1",
    messageId: "message-1",
    requestId,
    toolName: "Read",
    args: { path: "docs/guide.md" },
    resource: { action: "read", kind: "path", scope: "docs/guide.md" },
  };
}

function addPending(event = request()): void {
  pending.set(event.requestId, {
    sessionId: event.sessionId,
    event,
    workspaceRoot: root,
    finish: (choice, note) => {
      pending.delete(event.requestId);
      return choice === "deny" && note?.trim() ? { response: "deny", note } : choice;
    },
  });
}

async function preview(requestId = "request-1", kind: "allow" | "deny" = "allow") {
  const result = await actions.preview(requestId, kind);
  if (!result.ok) throw new Error(result.reasonCode);
  return { token: result.token };
}

async function config(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(configFile, "utf8")) as Record<string, unknown>;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "g04-qa-lifecycle-"));
  configFile = path.join(root, ".innocence", "config.json");
  await mkdir(path.join(root, "docs"), { recursive: true });
  await writeFile(path.join(root, "docs", "guide.md"), "fixture\n", "utf8");
  pending = new Map();
  publish.mockClear();
  actions = createPermissionActions(pending, () => root, publish);
});

afterEach(async () => {
  pending.clear();
  await rm(root, { recursive: true, force: true });
});

describe("G-04 QA approval lifecycle", () => {
  it("does not write when an auto-continue timeout settles the request during save", async () => {
    addPending();
    const save = await preview();
    let releaseWrite!: () => void;
    const writeGate = deferred();
    const writeReached = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const configDirectory = path.join(await fs.realpath(root), ".innocence");
    const originalWriteFile = fs.writeFile.bind(fs);
    const writeSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.writeFile>) => {
      const result = await originalWriteFile(...args);
      if (path.dirname(String(args[0])).toLowerCase() === configDirectory.toLowerCase()) {
        releaseWrite();
        await writeGate.promise;
      }
      return result;
    });
    try {
      const saving = actions.respond("request-1", "allow", { save });
      await writeReached;
      pending.get("request-1")!.finish("deny");
      writeGate.resolve();
      await expect(saving).resolves.toMatchObject({ ok: false, reasonCode: "expired" });
      expect(publish).not.toHaveBeenCalled();
      await expect(readFile(configFile)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(path.join(root, ".innocence"))).toEqual([]);
    } finally {
      writeGate.resolve();
      writeSpy.mockRestore();
    }
  });

  it("preserves the pending request after a write failure so retry and one-time decision both work", async () => {
    addPending();
    const save = await preview("request-1", "deny");
    const renameSpy = vi.spyOn(fs, "rename").mockRejectedValueOnce(
      Object.assign(new Error("simulated replacement failure"), { code: "EACCES" }),
    );
    try {
      await expect(actions.respond("request-1", "deny", { save })).resolves.toMatchObject({
        ok: false,
        reasonCode: "writeFailed",
      });
      expect(pending.has("request-1")).toBe(true);
      await expect(readFile(configFile)).rejects.toMatchObject({ code: "ENOENT" });
      expect(publish).not.toHaveBeenCalled();
    } finally {
      renameSpy.mockRestore();
    }

    await expect(actions.respond("request-1", "deny", { save })).resolves.toEqual({ ok: true });
    expect(await config()).toEqual({ permissions: { deny: ["Read(docs/guide.md)"] } });
    expect(pending.size).toBe(0);
    expect(publish).toHaveBeenCalledOnce();
  });

  it("allows a one-time decision after save failure without retaining or replaying the note", async () => {
    addPending();
    const save = await preview("request-1", "deny");
    const renameSpy = vi.spyOn(fs, "rename").mockRejectedValueOnce(
      Object.assign(new Error("simulated replacement failure"), { code: "EACCES" }),
    );
    const note = "  只拒绝本次\n保留原始空白  ";
    try {
      await expect(actions.respond("request-1", "deny", { save, note })).resolves.toMatchObject({
        ok: false,
        reasonCode: "writeFailed",
      });
    } finally {
      renameSpy.mockRestore();
    }
    expect(pending.get("request-1")!.preview).toBeDefined();

    await expect(actions.respond("request-1", "deny", { note })).resolves.toEqual({ ok: true });
    expect(pending.size).toBe(0);
    expect(publish).not.toHaveBeenCalled();
    await expect(readFile(configFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("adds at most one rule for repeated explicit confirmations", async () => {
    addPending();
    const save = await preview();
    await expect(actions.respond("request-1", "allow", { save })).resolves.toEqual({ ok: true });
    await expect(actions.respond("request-1", "allow", { save })).resolves.toMatchObject({
      ok: false,
      reasonCode: "expired",
    });
    expect(await config()).toEqual({ permissions: { allow: ["Read(docs/guide.md)"] } });
    expect(publish).toHaveBeenCalledOnce();
  });
});
