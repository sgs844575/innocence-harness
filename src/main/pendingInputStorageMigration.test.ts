import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyPendingInputStore, createPendingInputStore, type PendingInputDraft, type PendingInputStore } from "./pendingInputStore";

let dir: string, source: string, target: string;
let a: PendingInputStore, b: PendingInputStore;
const draft = (sessionId: string): PendingInputDraft => ({
  sessionId, sessionCreatedAt: 100, workspaceRoot: dir, workspaceId: "a".repeat(64),
  routeId: "main", taskId: "", turnId: "msg_" + randomUUID(), kind: "queue", text: "private message", attachments: [],
});

beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pending-migration-")));
  source = path.join(dir, "from");
  target = path.join(dir, "to");
  await fs.mkdir(source);
  await fs.mkdir(target);
  a = createPendingInputStore(source);
  b = createPendingInputStore(target);
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }); });

describe("输入清单跨根迁移", () => {
  it("与接收串行，旧根清空及新接收均可随根切换，独有会话保持原样", async () => {
    const id = "sess_roundtrip";
    const other = await b.put(draft("sess_unique"));
    const put = a.put(draft(id));
    await copyPendingInputStore(source, target);
    const first = await put;
    expect(await b.list(id)).toEqual([first]);
    expect(await b.list(other.sessionId)).toEqual([other]);
    await b.remove(first);
    await copyPendingInputStore(target, source);
    expect(await a.list(id)).toEqual([]);
    const next = await a.put(draft(id));
    await copyPendingInputStore(source, target);
    expect(await b.list(id)).toEqual([next]);
    await b.drop(id);
    await copyPendingInputStore(target, source);
    expect(await a.list(id)).toEqual([]);
  });

  it("目标里的终态不能被旧源覆盖，按较新方向复制保留状态", async () => {
    for (const action of ["claim", "expire", "remove"] as const) {
      const id = "sess_" + action;
      const item = await a.put(draft(id));
      await copyPendingInputStore(source, target);
      if (action === "claim") await b.claim(item, "msg_run");
      else if (action === "expire") await b.expire(id);
      else await b.remove(item);
      await expect(copyPendingInputStore(source, target)).rejects.toThrow();
      expect(await b.claim(item, "msg_again")).toBeNull();
      await copyPendingInputStore(target, source);
      expect(await a.list(id)).toEqual(await b.list(id));
      expect(await a.claim(item, "msg_try")).toBeNull();
    }
  });

  it("已提交删除不复制原文，未决删除与不可信源阻断迁移", async () => {
    const id = "sess_deleted";
    const original = await a.put(draft(id));
    await copyPendingInputStore(source, target);
    const marker = path.join(source, ".session-delete." + id + "." + randomUUID());
    await fs.writeFile(marker + ".pending", "");
    await expect(copyPendingInputStore(source, target)).rejects.toThrow();
    expect(await b.list(id)).toEqual([original]);
    await fs.rename(marker + ".pending", marker + ".done");
    await copyPendingInputStore(source, target);
    expect(await b.list(id)).toEqual([]);
    await a.drop(id);
    await fs.unlink(marker + ".done");
    const bad = "sess_bad";
    await a.put(draft(bad));
    const file = path.join(source, "pending-inputs", createHash("sha256").update(bad).digest("hex") + ".json");
    await fs.writeFile(file, "private message");
    await expect(copyPendingInputStore(source, target)).rejects.toThrow(/^Pending input unavailable$/);
    expect(await b.list(bad)).toEqual([]);
  });
});
