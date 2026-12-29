import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  copyPendingInputStore, createPendingInputStore, type ApprovalDraft, type PendingInputDraft, type PendingInputStore,
} from "./pendingInputStore";

let root: string;
let store: PendingInputStore;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const manifest = (id: string) => path.join(root, "pending-inputs", digest(id) + ".json");
const owner = (sessionId: string) => ({
  sessionId, sessionCreatedAt: 100, workspaceRoot: root, workspaceId: digest("root"),
  routeId: "main", taskId: "", turnId: "msg_turn",
});
const approval = (sessionId: string): ApprovalDraft => ({
  ...owner(sessionId), origin: "main", invocationId: "inv-" + randomUUID(),
  callDigest: digest(randomUUID()), argsDigest: digest("arguments"), tool: "Edit",
  proof: {
    path: "src/main.ts", identity: digest("file"), beforeHash: digest("before"),
    afterHash: digest("after"), rulesVersion: digest("rules"), permissionMode: "ask",
  },
});
const text = (sessionId: string): PendingInputDraft => ({
  ...owner(sessionId), kind: "steer", text: "queued", attachments: [],
});

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "approval-store-")));
  store = createPendingInputStore(root);
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await fs.rm(root, { recursive: true, force: true, maxRetries: 3 }); });

describe("审批与输入共用受保护清单", () => {
  it("同轮多项登记使用不可变快照，按统一序号查询并隔离两种操作", async () => {
    const id = "sess_families";
    const original = approval(id);
    const draft = structuredClone(original);
    const first = store.approvals.begin(draft);
    draft.proof!.path = "replacement";
    draft.workspaceId = "bad";
    const second = store.put(text(id));
    const third = store.approvals.begin(approval(id));
    const [left, message, right] = await Promise.all([first, second, third]);
    expect(left).toMatchObject({ ...original, kind: "approval", state: "waiting" });
    expect([left.order, message.order, right.order]).toEqual([1, 2, 3]);
    await expect(store.approvals.begin(original)).rejects.toThrow();
    await expect(store.approvals.begin({ ...original, argsDigest: digest("different") })).rejects.toThrow();
    expect(await store.list(id)).toEqual([message]);
    expect(await store.approvals.list(id)).toEqual([left, right]);
    expect(await store.claim(left, "msg_wrong")).toBeNull();
    expect(await store.remove(left)).toBe(false);
    expect(await store.approvals.claim(message)).toBeNull();
    expect(await store.approvals.suspend(message)).toBeNull();
    expect(await store.approvals.remove(message)).toBe(false);
    expect(await store.approvals.remove(left)).toBe(true);
    expect(await store.approvals.list(id)).toEqual([right]);
    expect(await store.list(id)).toEqual([message]);
    await store.drop(id);
  });

  it("挂起与领取只更新命中的版本，跨实例竞争仅一个获准，已认领记录重启后仅供核查", async () => {
    const id = "sess_suspend";
    const item = await store.approvals.begin(approval(id));
    const sibling = await store.approvals.begin(approval(id));
    const suspended = await store.approvals.suspend(item);
    expect(suspended).toMatchObject({ id: item.id, state: "waiting", suspended: true });
    expect(suspended!.version).not.toBe(item.version);
    expect(await store.approvals.suspend(suspended!)).toBeNull();
    expect(await store.approvals.claim(item)).toBeNull();
    expect(await store.approvals.remove(item)).toBe(false);
    const other = createPendingInputStore(root).approvals;
    expect(await other.list(id)).toEqual([suspended, sibling]);
    const ref = { ...suspended! };
    const first = other.claim(ref);
    ref.id = sibling.id;
    ref.version = sibling.version;
    const [claimed, duplicate] = await Promise.all([first, store.approvals.claim(suspended!)]);
    expect(claimed).toMatchObject({ id: item.id, state: "claimed" });
    expect(claimed!.suspended).toBeUndefined();
    expect(claimed!.version).not.toBe(suspended!.version);
    expect(duplicate).toBeNull();
    expect(await createPendingInputStore(root).approvals.claim(claimed!)).toBeNull();
    expect(await other.suspend(claimed!)).toBeNull();
    expect(await other.remove(suspended!)).toBe(false);
    expect(await store.approvals.list(id)).toEqual([claimed, sibling]);
    expect(await store.approvals.remove(claimed!)).toBe(true);
    await store.drop(id);
  });

  it("没有原始文件证据只能由本次实时请求结算，重启或关机挂起后不能获取授权", async () => {
    const id = "sess_readonly";
    const input: ApprovalDraft = { ...approval(id), tool: "other", origin: "subagent", proof: undefined };
    const live = await store.approvals.begin(input);
    const peer = createPendingInputStore(root).approvals;
    expect(await peer.list(id)).toEqual([live]);
    expect(await peer.claim(live)).toBeNull();
    expect(await store.approvals.claim(live)).toMatchObject({ state: "claimed" });
    const item = await store.approvals.begin({ ...approval(id), tool: "Read", origin: "unknown", proof: undefined });
    const suspended = await store.approvals.suspend(item);
    expect(await store.approvals.claim(suspended!)).toBeNull();
    expect(await peer.claim(suspended!)).toBeNull();
    expect(await peer.remove(suspended!)).toBe(true);
    await store.drop(id);
  });

  it("重发同时过期两个等待集，已认领保持只读，整会话删除不留路径、摘要与正文", async () => {
    const id = "sess_expire";
    const waiting = await store.approvals.begin(approval(id));
    const suspended = await store.approvals.suspend(waiting);
    const claimed = await store.approvals.claim(await store.approvals.begin(approval(id)));
    await store.put(text(id));
    await store.expire(id);
    const [expired, done] = await store.approvals.list(id);
    expect(expired).toMatchObject({ id: waiting.id, state: "expired" });
    expect(expired!.version).not.toBe(suspended!.version);
    expect(expired!.suspended).toBeUndefined();
    expect(done).toEqual(claimed);
    expect(await store.approvals.claim(expired!)).toBeNull();
    expect(await store.approvals.remove(suspended!)).toBe(false);
    expect(await store.list(id)).toMatchObject([{ state: "expired" }]);
    expect(await store.approvals.list("sess_fork")).toEqual([]);
    await store.drop(id);
    const raw = await fs.readFile(manifest(id), "utf8");
    for (const secret of [waiting.proof!.path, waiting.argsDigest, waiting.callDigest, waiting.workspaceRoot, "queued"]) {
      expect(raw).not.toContain(secret);
    }
    expect(await store.approvals.list(id)).toEqual([]);
  });

  it("最终发布前撤回，登记抛错，领取与移除保持原状态", async () => {
    const id = "sess_cancel";
    const input = approval(id);
    await expect(store.approvals.begin(input, () => false)).rejects.toThrow();
    expect(await store.approvals.list(id)).toEqual([]);
    const item = await store.approvals.begin(input);
    const open = fs.open;
    let current = true;
    const spy = vi.spyOn(fs, "open").mockImplementation(async (name, flags, mode) => {
      const handle = await open(name, flags, mode);
      if (path.dirname(String(name)) === path.join(root, "pending-inputs", "temp")) current = false;
      return handle;
    });
    expect(await store.approvals.claim(item, () => current)).toBeNull();
    expect(current).toBe(false);
    current = true;
    expect(await store.approvals.remove(item, () => current)).toBe(false);
    expect(current).toBe(false);
    spy.mockRestore();
    expect(await store.approvals.list(id)).toEqual([item]);
    await store.drop(id);
  });

  it("承认一期固定字节清单，共享数量限额，附件清理只收集输入引用", async () => {
    const id = "sess_legacy";
    const source = { key: "sha256:" + digest("content"), mediaType: "text/plain", byteLength: 7 };
    const records = Array.from({ length: 99 }, (_, i) => {
      const value = {
        ...text(id), turnId: "msg_" + i, attachments: [{ type: "attachment", name: "x.txt", source, representations: [] }],
        id: randomUUID(), createdAt: 200 + i, order: i + 1, state: "waiting",
      };
      return { ...value, version: digest(JSON.stringify(value)) };
    });
    const value = { schema: 1, sessionId: id, sessionCreatedAt: 100, revision: 99, lastOrder: 99, records };
    const legacy = { ...value, version: digest(JSON.stringify(value)) };
    await fs.mkdir(path.dirname(manifest(id)), { recursive: true });
    await fs.writeFile(manifest(id), JSON.stringify(legacy));
    expect(await store.list(id)).toEqual(records);
    const item = await store.approvals.begin(approval(id));
    expect(item.order).toBe(100);
    await expect(store.approvals.begin(approval(id))).rejects.toThrow();
    await expect(store.put(text(id))).rejects.toThrow();
    expect(await store.attachmentKeys()).toEqual(new Set([source.key]));
    expect(await store.list(id)).toEqual(records);
    await store.drop(id);
  });

  it("拒绝任意原始参数、不完整身份及跨域证据，错误不可带出私有内容", async () => {
    const id = "sess_proof";
    const base = approval(id);
    const invalid = [
      { args: { secret: "private" } }, { raw: "private" }, { invocationId: "../bad" }, { origin: "custom" },
      { argsDigest: "bad" }, { callDigest: "bad" }, { tool: "custom" }, { tool: "Read" },
      { taskId: "task_1" }, { routeId: "agent" }, { workspaceId: "" }, { origin: "automation" },
    ];
    const proof = [
      { path: "" }, { path: "../file" }, { path: "secrets.key" }, { path: ".git/entry" },
      { path: ".innocence/file" }, { beforeHash: null }, { afterHash: "bad" }, { identity: "bad" },
      { rulesVersion: "" }, { permissionMode: "custom" }, { content: "private" },
    ];
    for (const patch of [...invalid, ...proof.map((change) => ({ proof: { ...base.proof, ...change } }))]) {
      await expect(store.approvals.begin({ ...base, ...patch } as ApprovalDraft)).rejects.toThrow(/^Pending input unavailable$/);
    }
    const fresh = await store.approvals.begin({ ...base, tool: "Write", proof: { ...base.proof!, beforeHash: null } });
    expect(fresh.proof!.beforeHash).toBeNull();
    const file = manifest(id);
    const raw = await fs.readFile(file, "utf8");
    const original = JSON.parse(raw);
    const tampered = { ...original.records[0], toolCallId: "private" };
    delete tampered.version;
    const body = { ...original, records: [{ ...tampered, version: digest(JSON.stringify(tampered)) }] };
    delete body.version;
    await fs.writeFile(file, JSON.stringify({ ...body, version: digest(JSON.stringify(body)) }));
    await expect(store.approvals.list(id)).rejects.toThrow(/^Pending input unavailable$/);
    await expect(store.attachmentKeys()).rejects.toThrow();
    await fs.writeFile(file, raw);
    await store.drop(id);
  });

  it("两类记录同时移交，挂起与已认领状态完整迁回，失去资格的旧根不能重投", async () => {
    const from = path.join(root, "source");
    const to = path.join(root, "destination");
    const a = createPendingInputStore(from);
    const b = createPendingInputStore(to);
    const id = "sess_migration";
    const first = await a.approvals.begin(approval(id));
    const second = await a.approvals.begin(approval(id));
    const generic = await a.approvals.begin({ ...approval(id), tool: "other", proof: undefined });
    const message = await a.put(text(id));
    const commit = vi.fn();
    await copyPendingInputStore(from, to, commit);
    expect(commit).toHaveBeenCalledOnce();
    expect((await a.approvals.list(id)).every((item) => item.state === "expired")).toBe(true);
    expect(await a.approvals.claim(first)).toBeNull();
    expect(await a.approvals.suspend(second)).toBeNull();
    expect(await a.approvals.claim(generic)).toBeNull();
    expect(await b.approvals.claim(generic)).toBeNull();
    expect(await b.list(id)).toEqual([message]);
    const claimed = await b.approvals.claim(first);
    const suspended = await b.approvals.suspend(second);
    expect(await b.approvals.remove(generic)).toBe(true);
    await expect(copyPendingInputStore(from, to)).rejects.toThrow();
    await expect(copyPendingInputStore(to, from, () => { throw new Error("canceled"); })).rejects.toThrow();
    expect(await b.approvals.list(id)).toEqual([claimed, suspended]);
    expect(await b.list(id)).toEqual([message]);
    await copyPendingInputStore(to, from, commit);
    expect(commit).toHaveBeenCalledTimes(2);
    expect(await a.approvals.list(id)).toEqual([claimed, suspended]);
    expect(await a.approvals.claim(first)).toBeNull();
    expect(await a.approvals.claim(claimed!)).toBeNull();
    expect(await a.approvals.claim(second)).toBeNull();
    expect(await b.approvals.claim(suspended!)).toBeNull();
    expect(await a.approvals.claim(suspended!)).toMatchObject({ id: second.id, state: "claimed" });
    expect(await a.list(id)).toEqual([message]);
    await a.drop(id);
    await copyPendingInputStore(from, to, commit);
    expect(await b.approvals.list(id)).toEqual([]);
    expect(await b.list(id)).toEqual([]);
  });

  it("原实例的无证据实时资格仅在迁移成功后撤销，迁回不能复原", async () => {
    const from = path.join(root, "live-source");
    const to = path.join(root, "live-destination");
    const a = createPendingInputStore(from).approvals;
    const b = createPendingInputStore(to).approvals;
    const first = await a.begin({ ...approval("sess_a"), proof: undefined });
    const other = await b.begin({ ...approval("sess_b"), proof: undefined });
    await expect(copyPendingInputStore(from, to, () => { throw new Error("cancel"); })).rejects.toThrow();
    expect(await a.claim(first)).toMatchObject({ state: "claimed" });
    const next = await a.begin({ ...approval("sess_a"), proof: undefined });
    await copyPendingInputStore(from, to);
    expect(await b.claim(other)).toMatchObject({ state: "claimed" });
    expect(await b.claim(next)).toBeNull();
    await copyPendingInputStore(to, from);
    expect(await a.claim(next)).toBeNull();
  });

  it("其他实例完成终态后，旧清单副本不能借原实例的实时资格再领取", async () => {
    const peer = createPendingInputStore(root);
    for (const action of ["suspend", "remove", "expire", "drop"] as const) {
      const id = "sess_cross_" + action;
      const item = await store.approvals.begin({ ...approval(id), proof: undefined });
      const file = manifest(id);
      const snapshot = await fs.readFile(file);
      if (action === "drop" || action === "expire") await peer[action](id);
      else await peer.approvals[action](item);
      await fs.writeFile(file, snapshot);
      expect(await store.approvals.claim(item)).toBeNull();
      await store.drop(id);
    }
  });

  it("实时资格绑定最初登记版本，不能用于同编号的新版本", async () => {
    const id = "sess_updated";
    const item = await store.approvals.begin({ ...approval(id), proof: undefined });
    const file = manifest(id);
    const body = JSON.parse(await fs.readFile(file, "utf8"));
    const record = body.records[0];
    record.argsDigest = digest("new");
    delete record.version;
    record.version = digest(JSON.stringify(record));
    delete body.version;
    body.version = digest(JSON.stringify(body));
    await fs.writeFile(file, JSON.stringify(body));
    const [changed] = await store.approvals.list(id);
    expect(changed!.id).toBe(item.id);
    expect(await store.approvals.claim(changed!)).toBeNull();
    await store.drop(id);
  });

  it("失败后目标撤销受阻，显式迁回也不能用旧实例再次处理原审批", async () => {
    const from = path.join(root, "failed-source");
    const to = path.join(root, "failed-destination");
    const a = createPendingInputStore(from).approvals;
    const item = await a.begin({ ...approval("sess_partial"), proof: undefined });
    const target = path.join(to, "pending-inputs", digest(item.sessionId) + ".json");
    const rm = fs.rm;
    const block = vi.spyOn(fs, "rm").mockImplementation(async (name, options) => {
      if (name === target) throw new Error("blocked");
      return rm(name, options);
    });
    await expect(copyPendingInputStore(from, to, () => { throw new Error("cancel"); })).rejects.toThrow();
    block.mockRestore();
    expect(await a.claim(item)).toBeNull();
    await copyPendingInputStore(to, from);
    expect(await a.claim(item)).toBeNull();
  });
});
