import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSecureStorage } from "@innocenceharness/secure-storage-node";
import { createGitAdapter } from "@innocenceharness/task-git";
import {
  TURN_REVIEW_MAX_FILE_BYTES, TURN_REVIEW_MAX_TURN_BYTES, createTurnReviewStore,
  type StoredTurnReview, type TurnReviewInputFile, type TurnReviewStore,
} from "@innocenceharness/task-workspace";
import type { TurnReviewCommand, TurnReviewView } from "../shared/turnReviewIpc";
import { createTurnRestoreService, type TurnRestorePorts } from "./turnRestore";

const query = { sessionId: "session", messageId: "message" };
const request = { action: "prepare", ...query } as const;
const exec = promisify(execFile);
let temp: string;
let root: string;
let store: TurnReviewStore;
let record: StoredTurnReview;
let ports: TurnRestorePorts;
let service: ReturnType<typeof createTurnRestoreService>;
let active: boolean;
let leased: boolean;
let current: ReturnType<typeof vi.fn<TurnRestorePorts["current"]>>;
let permit: ReturnType<typeof vi.fn<TurnRestorePorts["permit"]>>;
let apply: ReturnType<typeof vi.fn<TurnRestorePorts["apply"]>>;
const filename = (name = "a.txt") => path.join(root, name);
const read = (name?: string) => fs.readFile(filename(name), "utf8");
const put = (value: string, name?: string) => fs.writeFile(filename(name), value, "utf8");

function file(name = "a.txt", before: string | null = "original", after: string | null = "end"): TurnReviewInputFile {
  return {
    path: name, sources: ["write"], before: before === null ? null : Buffer.from(before),
    after: after === null ? null : Buffer.from(after),
  };
}

beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), "turn-restore-"));
  root = path.join(await fs.realpath(temp), "project");
  await fs.mkdir(root);
  const storage = await openSecureStorage(path.join(temp, "private"), { dirs: ["objects", "checkpoints", "temp", "locks"] });
  store = createTurnReviewStore(storage);
  active = true;
  leased = false;
  current = vi.fn(async () => active);
  permit = vi.fn(async () => true);
  apply = vi.fn(createGitAdapter().applyAccepted);
  ports = {
    async withRecord(_query, use) { return use(record, store); },
    current, permit, apply,
    async withWorkspace(workspaceRoot, run) {
      if (leased || workspaceRoot !== root) throw new Error("bad scope");
      leased = true;
      try { return await run(); } finally { leased = false; }
    },
  };
  service = createTurnRestoreService(ports);
});
afterEach(async () => {
  service?.dispose();
  vi.restoreAllMocks();
  await fs.chmod(filename(), 0o644).catch(() => {});
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
});

async function setup(files = [file()], issues: StoredTurnReview["issues"] = []) {
  for (const entry of files) {
    if (!entry.after) continue;
    await fs.mkdir(path.dirname(filename(entry.path)), { recursive: true });
    await fs.writeFile(filename(entry.path), entry.after);
  }
  const scope = { sessionId: query.sessionId, routeId: "main", turnId: "authoritative", workspaceRoot: root };
  await store.save({ ...scope, files, issues });
  record = (await store.read(scope))!;
}

function view(): TurnReviewView {
  return {
    state: "recorded", issues: record.issues,
    files: record.files.map((entry) => ({
      path: entry.path, sources: entry.sources, kind: "text", hunks: [],
      change: !entry.beforeHash ? "created" : !entry.afterHash ? "deleted" : "modified",
    })),
  };
}

const decorate = () => service.decorate(query, record, view());
async function selection() {
  const result = await decorate();
  return { ...request, fileIds: result.files.map((item) => item.id!), version: result.version! };
}
async function prepare(owner = 1) {
  const command = await selection();
  const reply = await service.command(owner, command);
  if (reply.state !== "approval") throw new Error("no approval");
  return { command, reply, answer: { ...query, action: "answer", ticket: reply.ticket, approve: true } as const };
}
const error = (reason: string) => ({ state: "error", reason });

/** 在实际写入器备份就绪或首项生效后改变现场。 */
function duringWrite(count: 0 | 1, run: () => Promise<void>) {
  const change = vi.fn(run);
  apply.mockImplementationOnce(async (input) => {
    const hook = input.journal!;
    return createGitAdapter().applyAccepted({
      ...input,
      journal: {
        ...hook,
        async write(progress) {
          await hook.write(progress);
          if (!progress.committed && !change.mock.calls.length &&
              progress.entries.filter((item) => item.applied).length === count) await change();
        },
      },
    });
  });
  return change;
}

describe("实际替换前最后复核", () => {
  it.each(["discard", "busy", "deny", "readonly", "replaced"])("备份后撤回或更换目标时整批不动 %s", async (kind) => {
    await setup([file("first"), file()]);
    const { answer } = await prepare();
    const change = duringWrite(0, async () => {
      if (kind === "discard") service.discard(1);
      if (kind === "busy") active = false;
      if (kind === "deny") permit.mockImplementation(async (_, __, phase) => phase !== "preview");
      if (kind === "readonly") await fs.chmod(filename(), 0o444);
      if (kind === "replaced") {
        await fs.rename(filename(), filename("saved"));
        await put("end");
      }
    });
    const rename = vi.spyOn(fs, "rename");
    expect((await service.command(1, answer)).state).toBe("error");
    expect(change).toHaveBeenCalledOnce();
    expect(rename.mock.calls.some(([, to]) => to === filename("first"))).toBe(false);
    expect(await read()).toBe("end");
    expect(await read("first")).toBe("end");
  });

  it("写完第一项后余项的父目录换成同字节副本，撤销首项且不碰新目录", async () => {
    await setup([file(), file("sub/b")]);
    const { answer } = await prepare();
    const change = duringWrite(1, async () => {
      await fs.rename(filename("sub"), filename("saved"));
      await fs.mkdir(filename("sub"));
      await fs.copyFile(filename("saved/b"), filename("sub/b"));
    });
    expect((await service.command(1, answer)).state).toBe("error");
    expect(change).toHaveBeenCalledOnce();
    expect(await read()).toBe("end");
    expect(await read("sub/b")).toBe("end");
    expect(await read("saved/b")).toBe("end");
  });

  it("撤销时父目录已更换，不往新目录回填并保留待核查状态", async () => {
    await setup([file("sub/a", null), file()]);
    const { answer } = await prepare();
    const change = duringWrite(1, async () => {
      await fs.rename(filename("sub"), filename("saved"));
      await fs.mkdir(filename("sub"));
      await put("manual");
    });
    expect(await service.command(1, answer)).toEqual(error("uncertain"));
    expect(change).toHaveBeenCalledOnce();
    expect(await fs.readdir(filename("sub"))).toEqual([]);
    expect(await read()).toBe("manual");
    expect((await store.get(record))!.files[0].restoration).toBe("uncertain");
  });

  it("后续项审批失效仍安全撤销已写项", async () => {
    await setup([file(), file("b")]);
    const { answer } = await prepare();
    const change = duringWrite(1, async () => service.discard(1));
    expect(await service.command(1, answer)).toEqual(error("stale"));
    expect(change).toHaveBeenCalledOnce();
    expect(await read()).toBe("end");
    expect(await read("b")).toBe("end");
    expect((await store.get(record))!.version).toBe(record.version);
  });

  it("临时文件同步后、最终重读期间窗口关闭，实际替换前仍能撤销", async () => {
    await setup();
    const { answer } = await prepare();
    let closed = false;
    apply.mockImplementationOnce(async (input) => {
      if (input.mode !== "baseline" || !input.guard) throw new Error();
      const guard = input.guard;
      return createGitAdapter().applyAccepted({
        ...input, guard: {
          ...guard,
          async read(name) {
            const data = await guard.read(name);
            if ((await fs.readdir(root)).some((entry) => entry.endsWith(".tmp"))) {
              service.discard(1);
              closed = true;
            }
            return data;
          },
        },
      });
    });
    expect((await service.command(1, answer)).state).toBe("error");
    expect(closed).toBe(true);
    expect(await read()).toBe("end");
    expect(await fs.readdir(root)).toEqual(["a.txt"]);
  });

  it("同一缺失目录下重建多个被删除文件，接受写入器刚创建的上级目录", async () => {
    await setup([file("sub/nested/a", "A", null), file("sub/nested/b", "B", null)]);
    const { answer } = await prepare();
    expect(await service.command(1, answer)).toEqual({ state: "applied" });
    expect(await read("sub/nested/a")).toBe("A");
    expect(await read("sub/nested/b")).toBe("B");
  });

  it("进入基线预检才超出单文件预算，不打开超限文件读取正文", async () => {
    await setup();
    const { answer } = await prepare();
    const direct = vi.spyOn(fs, "readFile");
    const open = vi.spyOn(fs, "open");
    apply.mockImplementationOnce(async (input) => {
      await fs.truncate(filename(), TURN_REVIEW_MAX_FILE_BYTES + 1);
      direct.mockClear();
      open.mockClear();
      return createGitAdapter().applyAccepted(input);
    });
    expect((await service.command(1, answer)).state).toBe("error");
    expect(apply).toHaveBeenCalledOnce();
    expect(direct.mock.calls.some(([name]) => name === filename())).toBe(false);
    expect(open.mock.calls.some(([name]) => name === filename())).toBe(false);
    expect((await fs.stat(filename())).size).toBe(TURN_REVIEW_MAX_FILE_BYTES + 1);
  });
});

describe("按轮整文件决定", () => {
  it("组织真实路径审批，整组批准后还原字节和存在性，原始历史与索引不变", async () => {
    await exec("git", ["init"], { cwd: root, windowsHide: true });
    await put("staged");
    await exec("git", ["add", "a.txt"], { cwd: root, windowsHide: true });
    const index = await fs.readFile(filename(".git/index"));
    const old = "\uFEFF旧\r\nmixed\n";
    await setup([file("a.txt", old), file("new", null, ""), file("removed", "", null),
      file("子/二进制", "\0original", "\0end"), file("large", "a".repeat(280000), "end")]);
    const original = record.files.map(({ beforeHash, afterHash }) => [beforeHash, afterHash]);
    const { answer, reply, command } = await prepare();
    expect(reply).toEqual({
      state: "approval", ticket: expect.any(String), workspaceRoot: root,
      files: [
        { path: "a.txt", change: "modified" }, { path: "new", change: "created" },
        { path: "removed", change: "deleted" }, { path: "子/二进制", change: "modified" },
        { path: "large", change: "modified" },
      ],
    });
    expect(permit.mock.calls.filter(([, , action]) => action === "approve")).toHaveLength(0);
    expect(apply).not.toHaveBeenCalled();
    expect(await read()).toBe("end");
    permit.mockImplementation(async (_, paths, action) => action !== "approve" || (leased && paths.length === 5));
    expect(await service.command(1, answer)).toEqual({ state: "applied" });
    expect(permit.mock.calls.filter(([, , action]) => action === "approve")).toHaveLength(1);
    expect(apply).toHaveBeenCalledOnce();
    expect(await read()).toBe(old);
    await expect(read("new")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await read("removed")).toBe("");
    expect(await read("子/二进制")).toBe("\0original");
    expect(await read("large")).toHaveLength(280000);
    expect(await fs.readFile(filename(".git/index"))).toEqual(index);
    record = (await store.get(record))!;
    expect(record.files.map(({ beforeHash, afterHash }) => [beforeHash, afterHash])).toEqual(original);
    expect(record.files.every((item) => item.restoration === "restored")).toBe(true);
    expect((await decorate()).files.every((item) => item.status === "restored" && !item.id)).toBe(true);
    expect(await service.command(1, command)).toEqual(error("stale"));
  });

  it("筛选一项时只批准所选文件，其他项继续待审，旧版本不能重复使用", async () => {
    await setup([file(), file("b.txt")], ["ignored", "unverified", "changed"]);
    const command = await selection();
    const reply = await service.command(1, { ...command, fileIds: [command.fileIds[1]] });
    expect(reply).toMatchObject({ state: "approval", files: [{ path: "b.txt" }] });
    if (reply.state !== "approval") throw new Error();
    const answer = { action: "answer", ...query, approve: true, ticket: reply.ticket } as const;
    const replies = await Promise.all([service.command(1, answer), service.command(1, answer)]);
    expect(replies).toEqual([{ state: "applied" }, error("stale")]);
    expect(await read()).toBe("end");
    expect(await read("b.txt")).toBe("original");
    record = (await store.get(record))!;
    expect((await decorate()).files.map((item) => item.status)).toEqual(["pending", "restored"]);
    expect(await service.command(1, command)).toEqual(error("stale"));
  });

  it("忙碌、身份不符、继承和整轮证据不足时不读取工作区，不提供可操作版本", async () => {
    await setup();
    active = false;
    expect((await decorate()).version).toBeUndefined();
    active = true;
    for (const issues of [["limit"], ["storage"], ["interrupted"], ["uncertain"]] as const) {
      expect((await service.decorate(query, record, { ...view(), issues: [...issues] })).version).toBeUndefined();
    }
    expect((await service.decorate(query, record, { ...view(), inherited: true })).version).toBeUndefined();
    expect((await service.decorate(query, { ...record, routeId: "other" }, view())).version).toBeUndefined();
    expect((await service.decorate(query, { ...record, sessionId: "other" }, view())).version).toBeUndefined();
    record.files[0].restoration = "uncertain";
    expect(await decorate()).toMatchObject({ issues: ["uncertain"], files: [{ status: "unavailable" }] });
    expect(permit).not.toHaveBeenCalled();
  });

  it("拒绝未签发、重复、越界及携带额外授权或目录的选择", async () => {
    await setup();
    const command = await selection();
    const id = command.fileIds[0];
    for (const forged of [
      { ...command, fileIds: [] }, { ...command, fileIds: [id, id] }, { ...command, fileIds: ["a.txt"] },
      { ...command, version: "v0" }, { ...command, path: "a.txt" }, { ...command, workspaceRoot: root },
      { ...command, allow: true }, { ...command, messageId: "other" }, { ...command, sessionId: "other" },
    ]) {
      expect((await service.command(1, forged as TurnReviewCommand)).state).toBe("error");
    }
    expect(permit.mock.calls.some(([, , action]) => action === "preview")).toBe(false);
    expect(apply).not.toHaveBeenCalled();
  });

  it("票据限定窗口和申请，取消、过期、切换和释放均作废", async () => {
    await setup();
    const old = await prepare();
    const { answer } = await prepare();
    expect(old.answer.ticket).not.toBe(answer.ticket);
    expect(await service.command(1, old.answer)).toEqual(error("stale"));
    expect(await service.command(2, answer)).toEqual(error("stale"));
    expect(await service.command(1, { ...answer, approve: false })).toEqual({ state: "cancelled" });
    expect(await service.command(1, answer)).toEqual(error("stale"));
    const expired = await prepare();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);
    expect(await service.command(1, expired.answer)).toEqual(error("stale"));
    clock.mockRestore();
    const discarded = await prepare();
    service.discard(1);
    expect(await service.command(1, discarded.answer)).toEqual(error("stale"));
    const stopped = await prepare();
    service.dispose();
    expect(await service.command(1, stopped.answer)).toEqual(error("stale"));
    expect((await service.command(1, stopped.command)).state).toBe("error");
    expect(apply).not.toHaveBeenCalled();
  });

  it("审批时手改一项保护全组，删除后重建不得覆盖", async () => {
    await setup([file(), file("b", "old", null)]);
    const { answer, command } = await prepare();
    await put("manual", "b");
    expect(await service.command(1, answer)).toEqual(error("conflict"));
    expect(await service.command(1, command)).toEqual(error("conflict"));
    expect(await read()).toBe("end");
    expect(await read("b")).toBe("manual");
    expect(apply).not.toHaveBeenCalled();
  });

  it("审批过程中权限变化、工作区变忙和撤回均在写前生效", async () => {
    await setup();
    for (const scenario of ["deny", "busy", "discard"] as const) {
      active = true;
      const { answer } = await prepare();
      permit.mockImplementation(async (_row, _paths, action) => {
        if (action !== "approve") return true;
        if (scenario === "busy") active = false;
        if (scenario === "discard") service.discard(1);
        return scenario !== "deny";
      });
      const result = await service.command(1, answer);
      expect(result.state).toBe("error");
      expect(await service.command(1, answer)).toEqual(error("stale"));
      expect(apply).not.toHaveBeenCalled();
    }
  });

  it("批准前替换成链接或只读文件时不写，不借目录权限替换只读文件", async () => {
    await setup();
    const initial = await prepare();
    await fs.chmod(filename(), 0o444);
    expect((await service.command(1, initial.answer)).state).toBe("error");
    expect((await decorate()).files[0].status).toBe("unavailable");
    await fs.chmod(filename(), 0o644);
    const next = await prepare();
    await fs.link(filename(), filename("other"));
    expect((await service.command(1, next.answer)).state).toBe("error");
    expect(await read("other")).toBe("end");
    expect(apply).not.toHaveBeenCalled();
  });

  it("读权限批量拒绝后只允许可读路径对照，使用轮末而非轮前的内容", async () => {
    await setup([file(), file("other"), file("private")]);
    await put("manual");
    await put("restricted", "private");
    permit.mockImplementation(async (_, paths) => !paths.includes("private"));
    const result = await decorate();
    expect(result.files.map((item) => item.status)).toEqual(["conflict", "pending", "unavailable"]);
    expect(result.files[2].id).toBeUndefined();
    expect(result.files[0].comparable).toBe(true);
    expect(JSON.stringify(result)).not.toContain("manual");
    const compare = { ...query, action: "compare", version: result.version!, fileId: result.files[0].id! } as const;
    permit.mockClear();
    const content = vi.spyOn(store, "content");
    const comparison = await service.command(1, compare);
    expect(comparison).toMatchObject({
      state: "comparison", path: "a.txt", kind: "text", hunks: [{ before: "end", after: "manual" }],
    });
    expect(permit.mock.calls.every(([, names, phase]) => phase === "read" && names.join() === "a.txt")).toBe(true);
    expect(content).toHaveBeenCalledExactlyOnceWith(record.files[0].afterHash);
    permit.mockResolvedValue(false);
    expect(await service.command(1, compare)).toEqual(error("denied"));
    expect(content).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it("读取历史期间现场或权限再次改变，不返回任何工作区内容", async () => {
    await setup();
    await put("manual");
    const { fileIds, version } = await selection();
    const compare = { ...query, action: "compare", version, fileId: fileIds[0] } as const;
    const content = store.content;
    vi.spyOn(store, "content").mockImplementationOnce(async (hash) => {
      await put("sensitive");
      return content(hash);
    });
    expect(await service.command(1, compare)).toEqual(error("stale"));
    permit.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await service.command(1, compare)).toEqual(error("denied"));
    await put("end");
    expect(await service.command(1, compare)).toEqual(error("stale"));
  });

  it("重新核对旧记录的隐私路径、忽略规则和父目录，任一不可信都不写", async () => {
    await exec("git", ["init"], { cwd: root, windowsHide: true });
    await setup([file(), file("private.tmp"), file(".env.local"), file("node_modules/test")]);
    const result = await decorate();
    expect(result.files.map((item) => item.status)).toEqual(["pending", "pending", "unavailable", "unavailable"]);
    const command = { ...request, version: result.version!, fileIds: result.files.slice(0, 2).map((item) => item.id!) };
    const reply = await service.command(1, command);
    if (reply.state !== "approval") throw new Error();
    await put("*.tmp\n", ".gitignore");
    expect(await service.command(1, { ...query, action: "answer", approve: true, ticket: reply.ticket }))
      .toEqual(error("unavailable"));
    expect((await decorate()).files[1].status).toBe("unavailable");
    expect(apply).not.toHaveBeenCalled();
  });

  it("批准期间整目录被同字节副本替换，不向新目录写入", async () => {
    await setup([file("sub/item")]);
    const { answer } = await prepare();
    await fs.rename(filename("sub"), filename("saved"));
    await fs.mkdir(filename("sub"));
    await fs.copyFile(filename("saved/item"), filename("sub/item"));
    expect(await service.command(1, answer)).toEqual(error("conflict"));
    expect(await read("sub/item")).toBe("end");
    expect(apply).not.toHaveBeenCalled();
  });

  it("锁内授权后、写入前规则又被修改，按最新拒绝规则停手", async () => {
    await setup();
    let approved = false;
    permit.mockImplementation(async (_, __, action) => {
      if (action === "approve") approved = true;
      return !approved || action !== "preview";
    });
    const { answer } = await prepare();
    expect(await service.command(1, answer)).toEqual(error("denied"));
    expect(await read()).toBe("end");
    expect(apply).not.toHaveBeenCalled();
  });

  it("尚未返回的预览被撤销后不发布新票据，后续错误不回显底层细节", async () => {
    await setup();
    const command = await selection();
    permit.mockImplementationOnce(async () => { service.discard(1); return true; });
    expect(await service.command(1, command)).toEqual(error("stale"));
    const { answer } = await prepare();
    ports.withWorkspace = async () => { throw new Error("private-data"); };
    expect(await service.command(1, answer)).toEqual(error("failed"));
    expect(await service.command(1, answer)).toEqual(error("stale"));
    expect(apply).not.toHaveBeenCalled();
  });

  it("还原状态不确定时保留明确结果；从未调用授权端口也不能伪造成功", async () => {
    await setup();
    const restore = vi.spyOn(store, "restore").mockResolvedValueOnce("uncertain").mockResolvedValueOnce("applied");
    expect(await service.command(1, (await prepare()).answer)).toEqual(error("uncertain"));
    expect(await service.command(1, (await prepare()).answer)).toEqual(error("failed"));
    expect(restore).toHaveBeenCalledTimes(2);
    expect(apply).not.toHaveBeenCalled();
  });

  it("工作区文件后来增大，累计核对字节仍不超过单轮预算", async () => {
    const fits = TURN_REVIEW_MAX_TURN_BYTES / TURN_REVIEW_MAX_FILE_BYTES;
    const files = Array.from({ length: fits + 1 }, (_, i) => file(String(i)));
    await setup(files);
    const block = Buffer.alloc(TURN_REVIEW_MAX_FILE_BYTES);
    for (const item of files) await fs.writeFile(filename(item.path), block);
    const result = await decorate();
    expect(result.files.slice(0, fits).every((item) => item.status === "conflict")).toBe(true);
    expect(result.files[fits]).toMatchObject({ status: "unavailable" });
    expect(result.files[fits].id).toBeUndefined();
  });

  it("对照时遇到外链父目录或主窗口被释放，不带出任何当前内容", async () => {
    await setup([file("sub/item")]);
    await put("manual", "sub/item");
    const { fileIds, version } = await selection();
    const command = { ...query, action: "compare", version, fileId: fileIds[0] } as const;
    permit.mockImplementationOnce(async () => { service.discard(1); return true; });
    expect(await service.command(1, command)).toEqual(error("stale"));
    const outside = path.join(temp, "private-dir");
    await fs.rename(filename("sub"), outside);
    await fs.symlink(outside, filename("sub"), "junction");
    expect(await service.command(1, command)).toEqual(error("unavailable"));
    expect(await fs.readFile(path.join(outside, "item"), "utf8")).toBe("manual");
  });
});
