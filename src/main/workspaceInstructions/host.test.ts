import { expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TaskHandle } from "../taskRuntimeBridge";
import { inspectInstructions } from "@innocenceharness/plugin-instructions";
import { createInstructionHost, type InstructionClient, type InstructionHostPorts } from "./host";
import type { InstructionOutcome } from "../../shared/workspaceInstructionsIpc";

const ref = { sessionId: "session", createdAt: 50 };
const unwrap = <T>(r: InstructionOutcome<T>): T => { if (!r.ok) throw new Error(r.reason); return r.value; };
async function fixture() {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "instruction-host-")));
  const root = path.join(dir, "workspace"), data = path.join(dir, "data"), source = path.join(dir, "outside.md");
  await mkdir(root);
  await mkdir(data);
  await writeFile(source, "External rule.", "utf8");
  const target = path.join(root, "AGENTS.md");
  const local = path.join(root, "team.rules");
  await writeFile(local, "Project rule.", "utf8");
  const session = { id: ref.sessionId, title: "Demo", createdAt: ref.createdAt, updatedAt: 100, messageCount: 0, workspaceRoot: root };
  const ports: InstructionHostPorts = {
    session: key => key === session.id ? session : undefined, sessions: () => [session], transcript: () => null,
    dataRoot: () => data, verified: () => true, worktreeDir: () => path.join(data, "tasks", "worktrees"),
    binding: () => undefined, task: () => undefined, fallback: () => dir,
    blocked: () => false, ready: () => true, persistedTask: () => false, inspector: async () => inspectInstructions,
  };
  const host = createInstructionHost(ports);
  const client: InstructionClient = { document: {}, current: () => true, pick: async () => source };
  const cleanup = async () => {
    await host.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  };
  async function show() {
    const result = await host.read(client, ref, "preview");
    if (result.state !== "preview" || result.blocked) throw new Error(JSON.stringify(result));
    return result;
  }
  async function choose() {
    const { previewId } = await show();
    const list = unwrap(await host.sources(client, previewId));
    const file = list.files.find(row => row.name === "team.rules")!;
    expect(file.id).not.toBe(file.name);
    return { previewId, file, plan: unwrap(await host.prepare(client, previewId, file.id)) };
  }
  return { root, data, source, target, local, session, ports, host, client, show, choose, cleanup };
}

it("只交付摘要、来源句柄和一次性票据。取消与窗口换代后不执行", async () => {
  const f = await fixture();
  try {
    const { host, client } = f;
    expect(host.sessions()).toEqual([{ ...ref, title: "Demo", project: "workspace" }]);
    expect(await host.read(client, ref, "actual")).toEqual({ state: "unstarted" });
    const { file, plan, previewId } = await f.choose();
    expect(plan.destination).toBe(f.target);
    expect(plan.operation).toBe("create");
    expect(await host.decide({ ...client, document: {} }, plan.ticket, "confirm")).toMatchObject({ ok: false });
    expect(await host.decide(client, plan.ticket, "cancel")).toEqual({ ok: true, value: null });
    expect(await host.decide(client, plan.ticket, "confirm")).toMatchObject({ ok: false });
    expect(await host.prepare(client, previewId, f.source)).toMatchObject({ ok: false });
    const again = unwrap(await host.prepare(client, previewId, file.id));
    client.current = () => false;
    expect(await host.decide(client, again.ticket, "confirm")).toMatchObject({ ok: false });
    await expect(readFile(f.target)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await f.cleanup(); }
});

it("外部文件仅允许主机单选；复核刷新差异，重复点击只写一次，原会话不变", async () => {
  const f = await fixture();
  try {
    const { host, client } = f;
    const { previewId } = await f.show();
    const source = unwrap(await host.pick(client, previewId))!;
    expect(source.name).toBe(f.source);
    const first = unwrap(await host.prepare(client, previewId, source.id));
    await writeFile(f.source, "Updated.", "utf8");
    expect(await host.decide(client, first.ticket, "confirm")).toEqual({ ok: false, reason: "sourceChanged" });
    const next = unwrap(await host.prepare(client, previewId, source.id));
    expect(next.additions[0].text).toBe("Updated.");
    expect(next.ticket).not.toBe(first.ticket);
    const write = host.decide(client, next.ticket, "confirm");
    expect(host.busy(ref.sessionId)).toBe(true);
    expect(await host.decide(client, next.ticket, "confirm")).toMatchObject({ ok: false });
    expect(await write).toEqual({ ok: true, value: null });
    expect(await readFile(f.target, "utf8")).toBe("Updated.");
    expect(host.busy()).toBe(false);
    expect(await host.read(client, ref, "actual")).toEqual({ state: "unstarted" });
    const updated = await f.show();
    expect(updated.report.used).toBe(8);
    expect(JSON.stringify(updated)).not.toContain("Updated.");
  } finally { await f.cleanup(); }
});

it.each(["root", "recreated", "task", "retired", "scanning", "plugin", "preview", "runtime"])(
  "确认时重新识别实际会话、任务和宿主 (%s)", async mode => {
    const f = await fixture();
    try {
      const { host, client, ports } = f;
      const { plan } = await f.choose();
      if (mode === "root") f.session.workspaceRoot = f.data;
      if (mode === "recreated") f.session.createdAt++;
      if (mode === "task") ports.binding = () => ({ taskId: "task", routeId: "main" });
      if (mode === "retired") ports.persistedTask = () => true;
      if (mode === "scanning") ports.ready = () => false;
      if (mode === "plugin") ports.inspector = async () => "disabled";
      if (mode === "preview") await f.show();
      if (mode === "runtime") await host.dispose();
      expect(await host.decide(client, plan.ticket, "confirm")).toMatchObject({ ok: false });
      await expect(readFile(f.target)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await f.cleanup(); }
  },
);

it("任务使用有效工作树和实际端口的租约，锁内换路由时撤销并释放", async () => {
  const f = await fixture();
  try {
    const binding = { taskId: "task", routeId: "child" };
    const release = vi.fn();
    const port = vi.fn(async () => {
      f.ports.binding = () => ({ ...binding, routeId: "new" });
      return { ...binding, workspaceKey: f.root, [Symbol.asyncDispose]: release };
    });
    const task = { ...binding, sessionId: ref.sessionId, workspaceRoot: f.root, port: { acquireMutationContext: port } } as unknown as TaskHandle;
    f.session.workspaceRoot = f.data;
    f.ports.binding = () => binding;
    expect(await f.host.read(f.client, ref, "preview")).toEqual({ state: "unavailable" });
    f.ports.task = () => task;
    expect((await f.show()).rootKind).toBe("task");
    const { plan } = await f.choose();
    expect(await f.host.decide(f.client, plan.ticket, "confirm")).toMatchObject({ ok: false });
    expect(port).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(binding), expect.any(AbortSignal), "reject");
    expect(release).toHaveBeenCalledOnce();
    await expect(readFile(f.target)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await f.cleanup(); }
});

it("刷新后旧选择器迟到也不能向新预览带入路径", async () => {
  const f = await fixture();
  try {
    const { previewId } = await f.show();
    let started!: () => void;
    const entered = new Promise<void>(ok => { started = ok; });
    let finish!: (path: string) => void;
    f.client.pick = () => new Promise<string>(ok => { finish = ok; started(); });
    const choose = f.host.pick(f.client, previewId);
    await entered;
    await f.show();
    finish(f.source);
    expect(await choose).toEqual({ ok: false, reason: "expired" });
  } finally { await f.cleanup(); }
});


it("旧窗口的销毁只撤销对应文档的预览，无权清空后开的文档", async () => {
  const f = await fixture();
  try {
    const { host, client } = f;
    const { plan } = await f.choose();
    host.invalidate({});
    expect(await host.decide(client, plan.ticket, "cancel")).toEqual({ ok: true, value: null });
    const next = await f.choose();
    host.invalidate(client.document);
    expect(await host.decide(client, next.plan.ticket, "confirm")).toEqual({ ok: false, reason: "expired" });
    await expect(readFile(f.target)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await f.cleanup(); }
});

it.each(["bound", "fork", "task"])("显式暂存目录只查看自身，限制不随会话身份或任务转换消失 %s", async type => {
  const f = await fixture();
  const home = vi.spyOn(os, "homedir").mockReturnValue(f.root);
  try {
    const { ports, host, session } = f;
    const id = type === "fork" ? "parent" : session.id;
    const directory = path.join(f.root, ".innocence", "tmp", id);
    session.workspaceRoot = directory;
    await mkdir(directory, { recursive: true });
    await mkdir(path.join(path.dirname(directory), ".git"));
    await writeFile(path.join(path.dirname(directory), "AGENTS.md"), "Do not include this.", "utf8");
    await writeFile(path.join(directory, "AGENTS.md"), "This rule.", "utf8");
    const base = { sessionId: session.id, routeId: "main", workspaceRoot: directory };
    if (type === "fork") {
      expect(await host.read(f.client, ref, "preview")).toEqual({ state: "unavailable" });
      ports.session = key => key === session.id ? { ...session, forkedFrom: { sessionId: id } } : undefined;
    }
    const taskId = type === "task" ? "t" : undefined;
    if (taskId) {
      const binding = { taskId, routeId: "main" };
      ports.binding = () => binding;
      const task = { ...base, taskId } as TaskHandle;
      ports.task = () => task;
    }
    const snapshot = await f.show();
    expect(snapshot.rootKind).toBe(taskId ? "task" : "temporary");
    expect(snapshot.report.layers.map(item => item.directory)).toEqual([directory]);
    expect(snapshot.report.used).toBe(10);
    const surface = host.surface({ ...base, taskId } as Parameters<typeof host.surface>[0]);
    expect(surface.startOnly).toBe(true);
    expect(surface.instructionRootCurrent()).toBe(true);
    if (taskId) {
      ports.task = () => ({ ...base, taskId, sessionId: "another" }) as TaskHandle;
      expect(surface.instructionRootCurrent()).toBe(false);
      expect(await host.read(f.client, ref, "preview")).toEqual({ state: "unavailable" });
      ports.task = () => undefined;
      expect(surface.instructionRootCurrent()).toBe(false);
    }
  } finally { home.mockRestore(); await f.cleanup(); }
});

it("受管根下仅接纳已登记的隔离工作树，不沿用普通任务的会话根", async () => {
  const f = await fixture();
  try {
    const { ports, host, client } = f;
    const binding = { taskId: "task", routeId: "main" };
    ports.binding = () => binding;
    const area = ports.worktreeDir();
    const root = path.join(area, binding.taskId);
    const cache = path.join(f.data, "cache");
    ports.cacheRoot = () => cache;
    await mkdir(root, { recursive: true });
    await mkdir(cache);
    let task = { ...binding, workspaceKind: "git", mode: "isolated",
      sessionId: ref.sessionId, workspaceRoot: f.data } as TaskHandle;
    ports.task = () => task;
    for (const dir of [cache, f.data, path.join(area, "other"), root]) {
      task = { ...task, workspaceRoot: dir };
      expect(await host.read(client, ref, "preview")).toEqual({ state: "unavailable" });
    }
    await writeFile(path.join(root, ".git"), "gitdir: outside", "utf8");
    const result = await f.show();
    expect(result.report.root).toBe(root);
    expect(result.report.boundary).toBe("worktree");
    expect(result.rootKind).toBe("task");
  } finally { await f.cleanup(); }
});


it.each(["confirm", "cancel"] as const)("同文档票据%s遇到暂时失效，恢复后也不能重放", async decision => {
  const f = await fixture();
  try {
    const { plan } = await f.choose();
    f.ports.ready = () => false;
    expect(await f.host.decide(f.client, plan.ticket, decision)).toEqual({ ok: false, reason: "expired" });
    f.ports.ready = () => true;
    expect(await f.host.decide(f.client, plan.ticket, "confirm")).toEqual({ ok: false, reason: "expired" });
    await expect(readFile(f.target)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await f.cleanup(); }
});

it("分叉工作树指针丢失不能沿父项目读取，恢复后仍能看到工作树内层级", async () => {
  const f = await fixture();
  try {
    const branch = path.join(f.root, ".innocence", "worktrees", "fork_session");
    const root = path.join(branch, "app");
    await mkdir(root, { recursive: true });
    await mkdir(path.join(f.root, ".git"));
    await writeFile(f.target, "Original project.", "utf8");
    await writeFile(path.join(branch, "AGENTS.md"), "Branch.", "utf8");
    await writeFile(path.join(root, "AGENTS.md"), "Local.", "utf8");
    f.session.workspaceRoot = root;
    const lost = await f.host.read(f.client, ref, "preview");
    expect(lost).toMatchObject({ state: "preview", blocked: "unsafeTarget", report: { used: 6, boundary: "restricted" } });
    await writeFile(path.join(branch, ".git"), "gitdir: other", "utf8");
    const current = await f.show();
    expect(current.report.layers.map(layer => layer.directory)).toEqual([root, branch]);
    expect(current.report.used).toBe(13);
  } finally { await f.cleanup(); }
});
