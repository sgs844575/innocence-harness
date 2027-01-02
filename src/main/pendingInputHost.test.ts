import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { FsContentStore } from "@innocenceharness/attachment-node";
import { PDFDocument } from "@napi-rs/canvas";
import { importAttachmentFromBytes, renderScannedPage } from "./attachments";
import type { RuntimeSendRequest } from "@innocenceharness/harness-electron";
import { createPendingInputHost } from "./pendingInputHost";
import * as sessions from "./sessions";
import { forkMessagePrefix } from "./sessionFork";
import { initAppDataRoot } from "./appDataRoot";
import type { PendingRecoveryCommand } from "../shared/pendingRecoveryIpc";

let dir: string;
let workspace: string;
let sessionId: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pending-host-"));
  initAppDataRoot(dir);
  workspace = path.join(dir, "project");
  fs.mkdirSync(workspace);
  sessions.initSessionStore(dir);
  sessionId = sessions.createSession({ workspaceRoot: workspace }).id;
});
afterEach(async () => {
  await sessions.pendingInputs()?.settled();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function launch() {
  const turns: RuntimeSendRequest[] = [];
  const done: (() => void)[] = [];
  const state = { busy: true, vision: true, maxInput: 4096, background: false, beforeAppend: () => {}, taskId: "", routeId: "main", unavailable: false, recoverable: true, steer: false };
  const returned = vi.fn();
  const publish = vi.fn();
  const withdrawn = vi.fn();
  const promote = vi.fn();
  const changed = vi.fn();
  let seq = 0;
  const host = createPendingInputHost({
    resolve: () => ({ taskId: state.taskId, routeId: state.routeId, workspaceRoot: workspace, recoverable: state.recoverable, background: state.background }),
    running: () => state.busy,
    unavailable: () => state.unavailable,
    vision: () => state.vision,
    inputLimits: () => ({ maxInput: state.maxInput, inputImage: state.vision }),
    nextId: () => "msg_" + ++seq,
    mode: () => state.steer ? "steer" : "queue",
    publish, changed, returned,
    submit: async (request) => {
      turns.push(request);
      if (state.busy) {
        request.onDisposition?.(state.steer ? "steered" : "queued");
        await new Promise<void>((resolve) => done.push(resolve));
      } else {
        request.onDisposition?.("started");
        if (await request.pendingInput?.claim({ kind: "queue", workspaceRoot: workspace, turnId: request.messageId })) {
          state.beforeAppend();
          if (request.pendingInput!.current?.() === false) return;
          await request.pendingInput!.stored();
          request.onTurnStart?.();
        }
      }
    },
    steered: () => promote, withdrawn,
  });
  return { host, turns, done, state, publish, changed, withdrawn, promote, returned };
}

async function restart() {
  const first = launch();
  await first.host.send(sessionId, " First ", "one", []);
  first.state.steer = true;
  await first.host.send(sessionId, "Second", "two", []);
  expect(await first.host.list(sessionId)).toEqual({ ok: true, items: [] });
  expect(first.turns.map((r) => r.text)).toEqual(["First", "Second"]);
  sessions.initSessionStore(dir);
  const app = launch();
  app.state.busy = false;
  const result = await app.host.list(sessionId);
  if (!result.ok) throw new Error("missing");
  const [firstItem, second] = result.items;
  const command: PendingRecoveryCommand = { sessionId, id: firstItem!.id, version: firstItem!.version, action: "send" };
  return { ...app, first: firstItem!, second: second!, command };
}

it("重启不自动发送，恢复一次保留原文，插话显式投递为独立新回合", async () => {
  const { host, turns, publish, first, second, command } = await restart();
  expect(first).toMatchObject({ text: "First", kind: "queue", source: "main" });
  expect(second).toMatchObject({ text: "Second", kind: "steer" });
  expect(turns).toEqual([]);
  const results = await Promise.all([host.command(command), host.command(command)]);
  expect(results.filter(({ ok }) => ok)).toHaveLength(1);
  expect(turns).toHaveLength(1);
  expect(publish).toHaveBeenCalledOnce();
  const next = { ...command, id: second.id, version: second.version };
  expect(await host.command(next)).toEqual({ ok: true, action: "sent" });
  expect(turns[1]).toMatchObject({ text: "Second", interactionMode: "queue" });
  expect(await host.list(sessionId)).toEqual({ ok: true, items: [] });
});

it("掉电时仅认领未确认转录的项只供核查，已确认的插话不再出现", async () => {
  const { host, state, turns } = launch();
  await host.send(sessionId, "a", "one", []);
  state.steer = true;
  await host.send(sessionId, "b", "two", []);
  for (const [i, turn] of turns.entries()) {
    expect(await turn.pendingInput!.claim({
      kind: i ? "steer" : "queue", workspaceRoot: workspace, turnId: i ? "msg_running" : turn.messageId,
    })).toBe(true);
    if (i) await turn.pendingInput!.stored();
  }
  sessions.initSessionStore(dir);
  const after = launch();
  after.state.busy = false;
  const result = await after.host.list(sessionId);
  expect(result).toMatchObject({ ok: true, items: [{ text: "a", reason: "uncertain" }] });
  if (!result.ok) throw new Error("missing");
  const { id, version } = result.items[0]!;
  expect(await after.host.command({ sessionId, id, version, action: "send" })).toEqual({ ok: false, reason: "uncertain" });
  expect(await after.host.command({ sessionId, id, version, action: "discard" })).toEqual({ ok: true, action: "discarded" });
  expect(after.turns).toHaveLength(0);
});

it("守住原来源、工作区身份、运行与归档状态，拒绝附加字段以及失效窗口", async () => {
  const { host, state, turns, command } = await restart();
  expect((await host.command({ ...command, text: "injected" } as PendingRecoveryCommand)).ok).toBe(false);
  expect((await host.command(command, () => false)).ok).toBe(false);
  state.busy = true;
  expect(await host.command(command)).toEqual({ ok: false, reason: "active" });
  state.busy = false;
  state.taskId = "bound";
  expect(await host.command(command)).toEqual({ ok: false, reason: "route" });
  state.taskId = "";
  sessions.archiveSession(sessionId, true);
  expect((await host.command(command)).ok).toBe(false);
  sessions.archiveSession(sessionId, false);
  fs.renameSync(workspace, workspace + "-previous");
  fs.mkdirSync(workspace);
  expect(await host.command(command)).toEqual({ ok: false, reason: "workspace" });
  expect(turns).toHaveLength(0);
});

it("接收失败保留用户草稿，先于下一次提交恢复队列顺序", async () => {
  const { host, turns } = launch();
  const store = sessions.pendingInputs()!;
  vi.spyOn(store, "put").mockRejectedValueOnce(new Error("disk"));
  const accepted = await Promise.allSettled(["a", "b", "c"].map((text) => host.send(sessionId, text, text, [])));
  expect(accepted.map((item) => item.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  expect(turns.map((turn) => turn.text)).toEqual(["b", "c"]);
  expect(sessions.listMessages(sessionId).some((item) => item.id === "a")).toBe(false);
  expect((await store.list(sessionId)).map((item) => item.text)).toEqual(["b", "c"]);
});

it("关机或工作区改变时不认领，释放后可见，删除后无残留", async () => {
  const { host, state, turns, done } = launch();
  await host.send(sessionId, "a", "a", []);
  const request = turns[0]!;
  const target = { turnId: request.messageId, kind: "queue" as const, workspaceRoot: workspace };
  expect(await request.pendingInput!.claim({ ...target, workspaceRoot: dir })).toBe(false);
  state.unavailable = true;
  expect(await request.pendingInput!.claim(target)).toBe(false);
  state.unavailable = false;
  done[0]!();
  await host.settled();
  expect(await host.list(sessionId)).toMatchObject({ ok: true, items: [{ text: "a" }] });
  await sessions.deleteAfterDispose(sessionId, async () => {});
  expect(await sessions.pendingInputs()!.list(sessionId)).toEqual([]);
});


it("拒绝投递后清除临时气泡，失败输入不会被分叉复制或写入历史", async () => {
  const { host, state, done, turns } = launch();
  await host.send(sessionId, "Never delivered", "unsent", []);
  state.steer = true;
  await host.send(sessionId, "No steer", "no-steer", []);
  for (const finish of done) finish();
  state.busy = false;
  await host.settled();
  expect(sessions.listMessages(sessionId)).toEqual([]);
  expect(turns).toHaveLength(2);
  const child = await sessions.forkSession(sessionId);
  expect(child).toBeDefined();
  expect(sessions.listMessages(child!.id)).toEqual([]);
  expect(await host.list(child!.id)).toEqual({ ok: true, items: [] });
  expect(await host.list(sessionId)).toMatchObject({ ok: true, items: [{ text: "Never delivered" }, { text: "No steer" }] });
});

it("原附件和模型能力分别核对，不泄露对象键，不改变恢复状态", async () => {
  const before = launch();
  const content = new FsContentStore(path.join(dir, "content"));
  const { key, byteLength } = await content.put(Buffer.from("image"), "image/png");
  const ref = { key, byteLength, mediaType: "image/png" };
  await before.host.send(sessionId, "", "image", [{
    type: "attachment", source: ref, name: "image.png", representations: [{ kind: "image", content: ref }],
  }]);
  sessions.initSessionStore(dir);
  const app = launch();
  app.state.busy = false;
  app.state.vision = false;
  const listed = await app.host.list(sessionId);
  expect(listed).toMatchObject({ ok: true, items: [{ text: "", reason: "unsupported", attachments: [{ name: "image.png", byteLength }] }] });
  expect(JSON.stringify(listed)).not.toContain(key);
  if (!listed.ok) throw new Error("missing");
  const { id, version } = listed.items[0]!;
  const command = { id, version, sessionId, action: "send" as const };
  expect(await app.host.command(command)).toEqual({ ok: false, reason: "unsupported" });
  app.state.vision = true;
  fs.unlinkSync(content.objectPath(key));
  expect(await app.host.command(command)).toEqual({ ok: false, reason: "missing" });
  expect(app.turns).toHaveLength(0);
  expect(await app.host.list(sessionId)).toMatchObject({ ok: true, items: [{ version, reason: "missing" }] });
});

it("页图投递前重新核对实际输入上限和能力，失败保留原件、文本、已选页，重启后可显式重试", async () => {
  const pdf = new PDFDocument();
  for (const color of ["red", "blue", "green", "black"]) {
    const page = pdf.beginPage(220, 160);
    page.fillStyle = color;
    page.fillRect(0, 0, 220, 160);
    pdf.endPage();
  }
  const { part } = await importAttachmentFromBytes("plan.pdf", pdf.close());
  part.representations = await Promise.all([2, 4].map((page) => renderScannedPage(part.source, page)));
  const app = launch();
  app.state.maxInput = 1;
  await expect(app.host.send(sessionId, "keep", "user", [part])).rejects.toThrow("model-input-limit");
  expect(app.turns).toHaveLength(0);
  expect(sessions.listMessages(sessionId)).toEqual([]);
  app.state.maxInput = 4096;
  await app.host.send(sessionId, "keep", "user", [part]);
  const request = app.turns[0]!;
  app.state.maxInput = 1;
  expect(await request.pendingInput!.claim({ kind: "queue", workspaceRoot: workspace, turnId: request.messageId })).toBe(false);
  app.done[0]!();
  await app.host.settled();
  expect(sessions.listMessages(sessionId)).toEqual([]);
  sessions.initSessionStore(dir);
  const next = launch();
  next.state.busy = false;
  next.state.vision = false;
  const result = await next.host.list(sessionId);
  expect(result).toMatchObject({ ok: true, items: [{
    text: "keep", attachments: [{ name: "plan.pdf", pages: [2, 4] }], reason: "unsupported",
  }] });
  if (!result.ok) throw new Error("missing input");
  const { id, version } = result.items[0]!;
  const command = { sessionId, id, version, action: "send" as const };
  expect(await next.host.command(command)).toEqual({ ok: false, reason: "unsupported" });
  next.state.vision = true;
  next.state.maxInput = 1;
  expect(await next.host.command(command)).toEqual({ ok: false, reason: "unsupported" });
  expect(next.turns).toHaveLength(0);
  next.state.maxInput = 4096;
  expect(await next.host.command(command)).toEqual({ ok: true, action: "sent" });
  expect(next.turns[0]!.text).toEqual({ role: "user", parts: [{ type: "text", text: "keep" }, part] });
  expect(await next.host.list(sessionId)).toEqual({ ok: true, items: [] });
}, 30_000);

it("迁移中阻止投递，迁移失败后可重试。重发切断前一个版本的所有重试", async () => {
  const { host, command, turns } = await restart();
  await host.migrate(async () => {
    expect((await host.command(command)).ok).toBe(false);
    await expect(host.send(sessionId, "new")).rejects.toThrow();
    return { ok: false };
  });
  const validate = vi.fn();
  const op = vi.fn();
  await host.rewind(sessionId, validate, op);
  expect(validate).toHaveBeenCalledOnce();
  expect(op).toHaveBeenCalledOnce();
  expect(await host.command(command)).toEqual({ ok: false, reason: "stale" });
  expect(await host.list(sessionId)).toMatchObject({ ok: true, items: [{ reason: "expired" }, { reason: "expired" }] });
  expect(turns).toHaveLength(0);
});


it.each(["navigation", "archive", "workspace"] as const)("认领后、转录写入前再次核实 %s，失效保留核查记录", async (reason) => {
  const { command } = await restart();
  let live = true;
  const app = launch();
  app.state.busy = false;
  app.state.beforeAppend = () => {
    if (reason === "navigation") live = false;
    if (reason === "archive") sessions.archiveSession(sessionId, true);
    if (reason === "workspace") {
      fs.renameSync(workspace, workspace + "-old");
      fs.mkdirSync(workspace);
    }
  };
  const result = await app.host.command(command, () => live);
  expect(result.ok).toBe(false);
  expect(app.publish).not.toHaveBeenCalled();
  expect(await app.host.list(sessionId)).toMatchObject({ ok: true, items: [
    { reason: "uncertain", text: "First" }, { text: "Second" },
  ] });
});

it("撤销文档只在丢弃的最终发布前发生时，也保留原记录", async () => {
  const { host, command } = await restart();
  let live = true;
  const store = sessions.pendingInputs()!;
  const remove = store.remove;
  vi.spyOn(store, "remove").mockImplementationOnce((ref, current) => {
    live = false;
    return remove(ref, current);
  });
  expect(await host.command({ ...command, action: "discard" }, () => live)).toEqual({ ok: false, reason: "stale" });
  expect(await store.list(sessionId)).toHaveLength(2);
});


it("用户提交后切换任务路由，不把原消息转到新路由", async () => {
  const { host, turns, state } = launch();
  state.taskId = "task";
  state.routeId = "old";
  const pending = host.send(sessionId, "original task");
  state.routeId = "new";
  state.busy = false;
  await expect(pending).rejects.toThrow();
  expect(turns).toEqual([]);
  expect(sessions.listMessages(sessionId)).toEqual([]);
  expect(await sessions.pendingInputs()!.list(sessionId)).toEqual([]);
});


it("切换到空闲路由后，原路由的临时输入仍会阻止分叉，失效后撤回", async () => {
  const { host, state, done } = launch();
  state.routeId = "original";
  state.taskId = "task";
  await host.send(sessionId, "parked");
  state.routeId = "new";
  state.busy = false;
  await host.settled();
  expect(host.active(sessionId)).toBe(true);
  expect(host.active("another")).toBe(false);
  expect(host.busy(sessionId)).toBe(false);
  done[0]!();
  await host.settled();
  expect(host.active(sessionId)).toBe(false);
  expect(sessions.listMessages(sessionId)).toEqual([]);
});

it("整段分叉不会混入创建工作树期间新增的排队消息", async () => {
  const { host } = launch();
  sessions.appendMessage(sessionId, { role: "user", id: "first", parts: [{ type: "text", text: "ok" }], createdAt: 1 });
  const prefix = forkMessagePrefix(sessions.listMessages(sessionId));
  await host.send(sessionId, "later");
  expect(prefix?.map((m) => m.id)).toEqual(["first"]);
});

it("后台隔离会话重启后不复用普通会话权限投递", async () => {
  const app = launch();
  app.state.background = true;
  await app.host.send(sessionId, "isolated");
  sessions.initSessionStore(dir);
  const after = launch();
  after.state.busy = false;
  const list = await after.host.list(sessionId);
  expect(list).toMatchObject({ ok: true, items: [{ text: "isolated", source: "background", reason: "route" }] });
  if (!list.ok) throw new Error("missing");
  const { id, version } = list.items[0]!;
  expect(await after.host.command({ sessionId, id, version, action: "send" })).toEqual({ ok: false, reason: "route" });
  expect(after.turns).toHaveLength(0);
  expect(await after.host.command({ sessionId, id, version, action: "discard" })).toEqual({ ok: true, action: "discarded" });
});

it("原任务在写入接收记录期间发生切换，拒绝接收并让草稿留在原处", async () => {
  const { host, turns, state } = launch();
  state.routeId = "first";
  state.taskId = "task";
  const store = sessions.pendingInputs()!;
  const put = store.put;
  vi.spyOn(store, "put").mockImplementationOnce((draft, current) => {
    state.routeId = "other";
    return put(draft, current);
  });
  await expect(host.send(sessionId, "keep")).rejects.toThrow();
  expect(await store.list(sessionId)).toEqual([]);
  expect(turns).toEqual([]);
});


it("确认投递前不用排队正文改标题或写自描述头，入账后沿用自动改题", async () => {
  const { host, turns } = launch();
  const content = "Private draft";
  await host.send(sessionId, content);
  expect(sessions.getSession(sessionId)!.title).toBe("新会话");
  const transcript = sessions.getSessionTranscriptPath(sessionId)!;
  expect(fs.readFileSync(transcript, "utf8")).not.toContain(content);
  expect(fs.readFileSync(path.join(dir, "sessions.json"), "utf8")).not.toContain(content);
  const turn = turns[0]!;
  expect(await turn.pendingInput!.claim({ kind: "queue", turnId: turn.messageId, workspaceRoot: workspace })).toBe(true);
  await turn.pendingInput!.stored();
  expect(sessions.getSession(sessionId)!.title).toBe(content);
  expect(fs.readFileSync(transcript, "utf8")).toContain(content);
});

it("撤回未入账的用户输入及助手占位时报告实际位置，插话只撤回一次", async () => {
  const { host, done, state, withdrawn, promote } = launch();
  sessions.appendMessage(sessionId, { id: "q", role: "user", createdAt: 1, parts: [] });
  sessions.appendMessage(sessionId, { id: "a", role: "assistant", createdAt: 2, parts: [], streaming: true });
  await host.send(sessionId, "queued");
  state.steer = true;
  await host.send(sessionId, "steer");
  done[0]!();
  await host.settled();
  expect(withdrawn).toHaveBeenCalledExactlyOnceWith(sessionId, [3, 4]);
  done[1]!();
  await host.settled();
  expect(withdrawn).toHaveBeenCalledOnce();
  expect(promote).toHaveBeenCalledOnce();
  expect(sessions.listMessages(sessionId).map((m) => m.id)).toEqual(["q", "a"]);
});


it("投递未开始时仅退回对应输入和占位，已入账消息的运行错误正常处理", async () => {
  const { host, turns, done, returned } = launch();
  sessions.appendMessage(sessionId, { id: "active", role: "assistant", createdAt: 1, streaming: true, parts: [] });
  await host.send(sessionId, "one", "user1");
  await host.send(sessionId, "two", "user2");
  const [one, two] = turns;
  expect(host.provisional(sessionId, one!.messageId)).toBe(true);
  expect(host.provisional(sessionId, "user1")).toBe(true);
  expect(host.provisional(sessionId, "user2")).toBe(true);
  expect(host.provisional("other", one!.messageId)).toBe(false);
  done[0]!();
  await host.settled();
  expect(host.provisional(sessionId, one!.messageId)).toBe(false);
  expect(host.provisional(sessionId, "user1")).toBe(false);
  expect(returned).toHaveBeenCalledExactlyOnceWith({ sessionId, promptId: "user1", messageId: one!.messageId, streaming: true });
  const delivery = two!.pendingInput!;
  expect(await delivery.claim({ turnId: two!.messageId, workspaceRoot: workspace, kind: "queue" })).toBe(true);
  await delivery.stored();
  expect(host.provisional(sessionId, two!.messageId)).toBe(false);
  expect(host.provisional(sessionId, "user2")).toBe(false);
  done[1]!();
  await host.settled();
  expect(returned).toHaveBeenCalledOnce();
});

it("接收清单原子发布后才切换目标，原输入只在待处理清单保留", async () => {
  const { host, turns, state, returned } = launch();
  const store = sessions.pendingInputs()!;
  const put = store.put;
  vi.spyOn(store, "put").mockImplementationOnce(async (...args) => {
    const item = await put(...args);
    state.taskId = "later";
    state.busy = false;
    return item;
  });
  const { messageId } = await host.send(sessionId, "queued", "temporary");
  expect(turns).toHaveLength(0);
  expect(returned).toHaveBeenCalledExactlyOnceWith({ sessionId, promptId: "temporary", messageId, streaming: false });
  expect(sessions.listMessages(sessionId)).toEqual([]);
  expect(await host.list(sessionId)).toMatchObject({ ok: true, items: [{ text: "queued", reason: "route" }] });
});

it("空闲任务无有效工作区时不会先发布提示或退回原会话目录", async () => {
  const { host, state, turns, publish } = launch();
  state.busy = false;
  state.taskId = "missing";
  workspace = "";
  await expect(host.send(sessionId, "no fallback")).rejects.toThrow("Task workspace unavailable");
  expect(publish).not.toHaveBeenCalled();
  expect(turns).toEqual([]);
  expect(sessions.listMessages(sessionId)).toEqual([]);
});
