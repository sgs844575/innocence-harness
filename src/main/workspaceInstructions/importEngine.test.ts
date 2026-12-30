import { mkdirSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspectInstructions } from "@innocenceharness/plugin-instructions";
import { afterEach, expect, it, vi } from "vitest";
import type { InstructionOutcome } from "../../shared/workspaceInstructionsIpc";
import type { InstructionImportTarget } from "./importContract";
import { instructionImportEngine as engine } from "./importEngine";

const temp = path.resolve(os.tmpdir());
const roots = new Set<string>();
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots) {
    if (path.dirname(root) !== temp || !path.basename(root).startsWith("instructions-import-")) throw new Error("Invalid test root");
    await fs.rm(root, { recursive: true, force: true });
  }
  roots.clear();
});

async function fixture() {
  const dir = await fs.mkdtemp(path.join(temp, "instructions-import-"));
  roots.add(dir);
  const project = await fs.realpath(dir);
  const parent = path.join(project, "package");
  const root = path.join(parent, "work");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(path.join(project, ".git"));
  const source = path.join(project, "external");
  const destination = path.join(root, "AGENTS.md");
  await fs.writeFile(source, "Read me.", "utf8");
  const controller = new AbortController();
  const lock = vi.fn();
  const target = async (): Promise<InstructionImportTarget> => ({
    root, snapshot: await inspectInstructions(root), inspect: inspectInstructions,
    signal: controller.signal, active: () => !controller.signal.aborted, verify: async () => true,
    async withWorkspace(run) { lock(); return run(); },
  });
  return { root, project, parent, source, destination, target, controller, lock };
}

function unwrap<T>(result: InstructionOutcome<T>) {
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

it("按原始字节预演新建，保留来源 BOM、空行和混合换行，提交只执行一次", async () => {
  const { source, destination, target, lock } = await fixture();
  const text = "\ufeff标题\r\n\r\nRule\nNext\rEnd";
  await fs.writeFile(source, text, "utf8");
  const plan = unwrap(await engine.prepare(await target(), source));
  expect(plan.preview).toMatchObject({
    operation: "create", destination, source, priorLines: 0, context: [], addedBytes: Buffer.byteLength(text),
    includedBytes: Buffer.byteLength(text), before: 0, after: Buffer.byteLength(text), limit: 102400, truncated: 0, lost: [],
    additions: [
      { text: "\ufeff标题", ending: "CRLF" }, { text: "", ending: "CRLF" },
      { text: "Rule", ending: "LF" }, { text: "Next", ending: "CR" }, { text: "End", ending: "none" },
    ],
  });
  expect(lock).not.toHaveBeenCalled();
  await expect(fs.stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
  const [first, repeat] = await Promise.all([plan.commit(), plan.commit()]);
  expect(first).toEqual({ ok: true, value: null });
  expect(repeat).toEqual({ ok: false, reason: "expired" });
  expect(lock).toHaveBeenCalledOnce();
  expect(await fs.readFile(destination)).toEqual(Buffer.from(text));
});

it.each(["\r\n", "\n", "\r"])("原地追加旧名，未换行的旧末尾补分隔符 %j，来源字节保持不动", async newline => {
  const { root, target, source } = await fixture();
  const legacy = path.join(root, "agent.md");
  const old = ["\ufeffOne", "", "Three", "Four"].join(newline);
  const extra = "\ufeffRule.\n\n";
  await fs.writeFile(legacy, old, "utf8");
  await fs.writeFile(source, extra, "utf8");
  const plan = unwrap(await engine.prepare(await target(), source));
  const ending = newline === "\n" ? "LF" : newline === "\r" ? "CR" : "CRLF";
  expect(plan.preview).toMatchObject({
    operation: "append", destination: legacy, priorLines: 2, addedBytes: Buffer.byteLength(newline + extra),
    context: [{ text: "Three", ending }, { text: "Four", ending: "none" }],
    additions: [{ text: "", ending }, { text: "\ufeffRule.", ending: "LF" }, { text: "", ending: "LF" }],
  });
  expect(await plan.commit()).toEqual({ ok: true, value: null });
  expect(await fs.readFile(legacy)).toEqual(Buffer.from(old + newline + extra));
  expect(await fs.readdir(root)).toEqual(["agent.md"]);
});

it("预演近层占用造成上层跳过，确认后再读与预演一致", async () => {
  const { project, parent, destination, target, source } = await fixture();
  await fs.writeFile(destination, "x".repeat(90 * 1024 - 1) + "\n");
  await fs.writeFile(path.join(parent, "AGENTS.md"), "p".repeat(40 * 1024));
  const upper = path.join(project, "AGENTS.md");
  await fs.writeFile(upper, "q".repeat(10 * 1024));
  const plan = unwrap(await engine.prepare(await target(), source));
  expect(plan.preview).toMatchObject({ before: 102400, after: 90 * 1024 + 8, lost: [upper], addedBytes: 8, includedBytes: 8 });
  expect(await plan.commit()).toEqual({ ok: true, value: null });
  expect((await inspectInstructions(path.dirname(destination))).report.used).toBe(plan.preview.after);
});

it.each([0, 1, 4])("UTF-8 完整字符预算只剩 %i 字节，保留核心计算的实际可载入量", async available => {
  const { destination, target, source } = await fixture();
  await fs.writeFile(destination, "a".repeat(102400 - 1 - available) + "\n");
  await fs.writeFile(source, "中文");
  const plan = unwrap(await engine.prepare(await target(), source));
  expect(plan.preview).toMatchObject({
    addedBytes: 6, includedBytes: available === 4 ? 3 : 0, truncated: available === 4 ? 3 : 6,
  });
  expect(await plan.commit()).toEqual({ ok: true, value: null });
  expect((await fs.readFile(destination, "utf8")).endsWith("\n中文")).toBe(true);
});

it("仅列有限安全的工作区相对路径，隐藏数据和非单链接来源不在列表里", async () => {
  const { root, source, target } = await fixture();
  const docs = path.join(root, "docs");
  await fs.mkdir(docs);
  await fs.mkdir(path.join(root, ".ssh"));
  await fs.writeFile(path.join(root, ".ssh", "guide.txt"), "private");
  await fs.writeFile(path.join(root, "README.md"), "manual");
  await fs.writeFile(path.join(root, ".env.txt"), "private");
  await fs.writeFile(path.join(docs, "team.rules"), "one");
  await fs.link(source, path.join(root, "linked.md"));
  await fs.symlink(docs, path.join(root, "redirected"), "junction");
  const selected = unwrap(await engine.sources(await target()));
  expect(selected.list.files.map(file => file.name).sort()).toEqual(["README.md", "docs/team.rules"]);
  for (const { id, name } of selected.list.files) {
    expect(id).not.toContain(name);
    expect(selected.paths.get(id)).toBe(path.join(root, name));
  }
  expect(selected.list.truncated).toBe(false);
  expect(JSON.stringify(selected.list)).not.toContain(root);
});

it.each([
  ["emptyFile", "\ufeff  \r\n"], ["binary", "abc\0def"], ["binary", Buffer.from([0xc0, 0x80])],
  ["incomplete", "x".repeat(256 * 1024 + 1)], ["incomplete", "a\n".repeat(4097)],
] as const)("无法完整核对的来源被拒绝 %#", async (reason, bytes) => {
  const { root, source, target } = await fixture();
  await fs.writeFile(source, bytes);
  expect(await engine.prepare(await target(), source)).toEqual({ ok: false, reason });
  expect(await fs.readdir(root)).toEqual([]);
});

it("禁止同文件、父级跳转、硬链接、联接和不可确认的目标", async () => {
  const { root, source, destination, project, target } = await fixture();
  await fs.writeFile(destination, "old");
  const request = await target();
  expect(await engine.prepare(request, destination)).toEqual({ ok: false, reason: "same" });
  expect(await engine.prepare(request, root + path.sep + ".." + path.sep + "file")).toEqual({ ok: false, reason: "outsideFile" });
  const linked = path.join(root, "linked.txt");
  await fs.link(source, linked);
  expect(await engine.prepare(request, linked)).toEqual({ ok: false, reason: "symlink" });
  await fs.unlink(linked);
  await fs.symlink(project, path.join(root, "redirected"), "junction");
  expect(await engine.prepare(request, path.join(root, "redirected", "external"))).toEqual({ ok: false, reason: "symlink" });
  await fs.link(destination, linked);
  expect(await engine.blocked(await target())).toBe("unsafeTarget");
  expect(await fs.readFile(destination, "utf8")).toBe("old");
});

it("起点有空文件时不创建或覆盖其它候选", async () => {
  const { root, target, source } = await fixture();
  const legacy = path.join(root, "agent.md");
  await fs.writeFile(legacy, "\r\n");
  const request = await target();
  expect(await engine.blocked(request)).toBe("unsafeTarget");
  expect((await engine.prepare(request, source)).ok).toBe(false);
  expect(await fs.readdir(root)).toEqual(["agent.md"]);
});

it.each(["source", "rewritten", "target", "higher", "root", "upper", "boundary"] as const)(
  "等候工作区锁期间 %s 被替换，即使路径或字节相同也不落盘", async mode => {
    const { root, parent, project, source, target, destination } = await fixture();
    const legacy = path.join(root, "agent.md");
    const upper = path.join(project, "AGENTS.md");
    await fs.writeFile(legacy, "old");
    await fs.writeFile(upper, "upper");
    const request = await target();
    request.withWorkspace = async run => {
      if (mode === "source") await fs.writeFile(source, "changed");
      if (mode === "rewritten" || mode === "target") {
        const location = mode === "target" ? legacy : source;
        await fs.rename(location, location + ".bak");
        await fs.copyFile(location + ".bak", location);
      }
      if (mode === "higher") await fs.writeFile(destination, "keep");
      if (mode === "upper") await fs.writeFile(upper, "other");
      if (mode === "boundary") await fs.mkdir(path.join(parent, ".git"));
      if (mode === "root") {
        await fs.rename(root, root + "-old");
        await fs.mkdir(root);
        await fs.writeFile(legacy, "old");
      }
      return run();
    };
    const plan = unwrap(await engine.prepare(request, source));
    const reason = mode === "source" || mode === "rewritten" ? "sourceChanged" : "targetChanged";
    expect(await plan.commit()).toEqual({ ok: false, reason });
    expect(await fs.readFile(legacy, "utf8")).toBe("old");
    if (mode === "higher") expect(await fs.readFile(destination, "utf8")).toBe("keep");
  },
);

it.each(["source", "upper", "destination", "abort", "ownership"] as const)(
  "临时文件已同步之后复核 %s，拒绝时只清理自己的临时文件", async mode => {
    const { target, root, project, source, controller, destination } = await fixture();
    const upper = path.join(project, "AGENTS.md");
    await fs.writeFile(upper, "shared");
    const request = await target();
    const plan = unwrap(await engine.prepare(request, source));
    let changed = false;
    request.verify = async () => {
      if (!(await fs.readdir(root)).some(file => file.endsWith(".tmp"))) return true;
      changed = true;
      if (mode === "abort") controller.abort();
      if (mode === "source") await fs.writeFile(source, "new");
      if (mode === "upper") await fs.writeFile(upper, "changed");
      if (mode === "destination") await fs.writeFile(destination, "manual");
      return mode !== "ownership";
    };
    const reason = mode === "abort" || mode === "ownership" ? "expired" : mode === "source" ? "sourceChanged" : "targetChanged";
    expect(await plan.commit()).toEqual({ ok: false, reason });
    expect(changed).toBe(true);
    expect(await fs.readdir(root)).toEqual(mode === "destination" ? ["AGENTS.md"] : []);
    if (mode === "destination") expect(await fs.readFile(destination, "utf8")).toBe("manual");
  },
);

it.each(["blocked", "lost", "retry"] as const)("写入失败、回执丢失和占用后重试 %s", async mode => {
  const { root, destination, target, source } = await fixture();
  await fs.writeFile(destination, "keep");
  const plan = unwrap(await engine.prepare(await target(), source));
  const rename = fs.rename;
  vi.spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
    if (mode === "lost") await rename(from, to);
    if (mode === "retry") await fs.writeFile(source, "new");
    throw Object.assign(new Error("synthetic"), { code: mode === "retry" ? "EBUSY" : "EIO" });
  });
  const reason = mode === "retry" ? "sourceChanged" : mode === "lost" ? "uncertain" : "writeFailed";
  expect(await plan.commit()).toEqual({ ok: false, reason });
  expect(await plan.commit()).toEqual({ ok: false, reason: "expired" });
  expect(await fs.readFile(destination, "utf8")).toBe(mode === "lost" ? "keep\nRead me." : "keep");
  expect(await fs.readdir(root)).toEqual(["AGENTS.md"]);
});

it("拒绝只读文件，未获得工作区租约时不会写入", async () => {
  const { target, destination, source } = await fixture();
  await fs.writeFile(destination, "before");
  await fs.chmod(destination, 0o444);
  try {
    expect(await engine.blocked(await target())).toBe("readOnly");
    expect(await engine.prepare(await target(), source)).toEqual({ ok: false, reason: "readOnly" });
  } finally {
    await fs.chmod(destination, 0o644);
  }
  const request = await target();
  request.withWorkspace = async () => { throw new Error("Busy"); };
  const plan = unwrap(await engine.prepare(request, source));
  expect(await plan.commit()).toEqual({ ok: false, reason: "busy" });
  expect(await fs.readFile(destination, "utf8")).toBe("before");
});

it("工作区租约释放错误不能让已发布的文件再次提交", async () => {
  const { target, destination, source } = await fixture();
  const request = await target();
  request.withWorkspace = async run => { await run(); throw new Error("Release failed"); };
  const plan = unwrap(await engine.prepare(request, source));
  expect(await plan.commit()).toEqual({ ok: false, reason: "uncertain" });
  expect(await plan.commit()).toEqual({ ok: false, reason: "expired" });
  expect(await fs.readFile(destination, "utf8")).toBe("Read me.");
});

it.skipIf(process.platform !== "win32")("通过系统短目录访问时实际节点相同便允许预演和提交", async () => {
  const { target, project } = await fixture();
  const alias = path.join(temp, path.basename(project));
  const root = path.join(alias, "package", "work");
  const request = { ...await target(), root, snapshot: await inspectInstructions(root) };
  expect(await engine.blocked(request)).toBeUndefined();
  const plan = unwrap(await engine.prepare(request, path.join(alias, "external")));
  expect(await plan.commit()).toEqual({ ok: true, value: null });
  expect(await fs.readFile(path.join(root, "AGENTS.md"), "utf8")).toBe("Read me.");
});

it("不从隐私目录本身枚举", async () => {
  const { target, project } = await fixture();
  const root = path.join(project, ".ssh");
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, "notes.txt"), "private");
  const request = { ...await target(), root, snapshot: await inspectInstructions(root) };
  expect(await engine.sources(request)).toEqual({ ok: false, reason: "unsafeTarget" });
});

it("失去所有权后的确认即消耗本次计划，重新激活也不自动重试", async () => {
  const { target, source, lock } = await fixture();
  const request = await target();
  let active = true;
  request.active = () => active;
  const plan = unwrap(await engine.prepare(request, source));
  active = false;
  expect(await plan.commit()).toEqual({ ok: false, reason: "expired" });
  active = true;
  expect(await plan.commit()).toEqual({ ok: false, reason: "expired" });
  expect(lock).not.toHaveBeenCalled();
});

it("候选列表有界且优先提供规则文件，来源句柄每次重新签发", async () => {
  const { target, root } = await fixture();
  for (let i = 0; i < 130; i++) await fs.writeFile(path.join(root, "a" + i + ".md"), "ordinary");
  await fs.writeFile(path.join(root, "z.rules"), "preferred");
  const request = await target();
  const first = unwrap(await engine.sources(request));
  const second = unwrap(await engine.sources(request));
  expect(first.list.files).toHaveLength(128);
  expect(first.list.truncated).toBe(true);
  expect(first.list.files[0].name).toBe("z.rules");
  expect(second.paths.has(first.list.files[0].id)).toBe(false);
});

it("当前数据、默认数据及缓存目录都不列出，也不能经单文件选择绕过", async () => {
  const { target, root, project } = await fixture();
  const excludedRoots = [path.join(root, "data"), path.join(project, "storage"), path.join(root, "other")];
  for (const dir of excludedRoots) {
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "text.md"), "private");
  }
  const request = { ...await target(), excludedRoots };
  expect(unwrap(await engine.sources(request)).list.files).toEqual([]);
  for (const dir of excludedRoots) {
    const location = path.join(dir, "text.md");
    expect(await engine.prepare(request, location)).toEqual({ ok: false, reason: "outsideFile" });
    const alias = path.join(temp, path.basename(project), path.relative(project, location));
    expect(await engine.prepare(request, alias)).toEqual({ ok: false, reason: "outsideFile" });
  }
});

it("工作树在受管目录内时仍可选取本工作树文件，不能访问同根其他项目", async () => {
  const { target, project, root, source } = await fixture();
  const file = path.join(root, "about.md");
  await fs.writeFile(file, "project");
  const request = { ...await target(), excludedRoots: [project] };
  const selection = unwrap(await engine.sources(request));
  expect(selection.list.files).toMatchObject([{ name: "about.md" }]);
  expect(await engine.prepare(request, source)).toEqual({ ok: false, reason: "outsideFile" });
  const plan = unwrap(await engine.prepare(request, file));
  expect(await plan.commit()).toEqual({ ok: true, value: null });
});

it.each(["alias", "lower"] as const)("空目录新建后第二候选的 %s 结果是否可接受", async mode => {
  const { target, source } = await fixture();
  const request = await target();
  const inspect = request.inspect;
  request.inspect = async (root, options) => {
    const next = await inspect(root, options);
    const layer = next.report.layers[0];
    if (!options?.overrideStart && layer.fileName) {
      const alternate = layer.candidates[1];
      alternate.reason = mode === "lower" ? "lower" : alternate.reason === "missing" ? "alias" : "missing";
    }
    return next;
  };
  const plan = unwrap(await engine.prepare(request, source));
  expect(await plan.commit()).toEqual(mode === "alias" ? { ok: true, value: null } : { ok: false, reason: "uncertain" });
});

it("受管数据根本身不可写入", async () => {
  const { target, root } = await fixture();
  const request = { ...await target(), excludedRoots: [root] };
  expect(await engine.blocked(request)).toBe("unsafeTarget");
});

it.each(["source", "destination"])("末次异步校验之后 %s 改变也不能发布", async mode => {
  const { target, root, source, destination } = await fixture();
  const request = await target();
  const plan = unwrap(await engine.prepare(request, source));
  const inspect = request.inspect;
  let armed = false, checks = 0;
  request.inspect = async (folder, options) => {
    const current = await inspect(folder, options);
    if (options?.overrideStart && (await fs.readdir(root)).some(file => file.endsWith(".tmp"))) armed = true;
    return current;
  };
  request.active = () => {
    // 第一次是复核来源后的活性检查，第二次紧靠原子发布，模拟外部刚完成的保存。
    if (armed && ++checks === 2) {
      if (mode === "source") writeFileSync(source, "new version", "utf8");
      else writeFileSync(destination, "manual", { flag: "wx", encoding: "utf8" });
    }
    return true;
  };
  const reason = mode === "source" ? "sourceChanged" : "targetChanged";
  expect(await plan.commit()).toEqual({ ok: false, reason });
  expect(await fs.readdir(root)).toEqual(mode === "destination" ? ["AGENTS.md"] : []);
  if (mode === "destination") expect(await fs.readFile(destination, "utf8")).toBe("manual");
});

it.each(["created", "unsupported", "cleanup"] as const)("原子新建 %s 时区分并发占用、失败与发布不确定", async mode => {
  const { target, source, destination, root } = await fixture();
  const plan = unwrap(await engine.prepare(await target(), source));
  const link = fs.link;
  vi.spyOn(fs, "link").mockImplementationOnce(async (from, to) => {
    if (mode === "unsupported") throw Object.assign(new Error("Unsupported"), { code: "ENOTSUP" });
    if (mode === "created") await fs.writeFile(to, "manual", { flag: "wx" });
    await link(from, to);
  });
  if (mode === "cleanup") vi.spyOn(fs, "unlink").mockRejectedValueOnce(new Error("Busy"));
  const reason = mode === "created" ? "targetChanged" : mode === "unsupported" ? "writeFailed" : "uncertain";
  expect(await plan.commit()).toEqual({ ok: false, reason });
  if (mode === "unsupported") expect(await fs.readdir(root)).toEqual([]);
  else expect(await fs.readFile(destination, "utf8")).toBe(mode === "created" ? "manual" : "Read me.");
});

it.each(["preferred", "upper", "marker", "solo", "worktree"])(
  "末次活性回调时 %s 改变了层级决定，不能向旧名文件追加", async mode => {
    const { target, project, root, source, destination, parent } = await fixture();
    const legacy = path.join(root, "agent.md");
    const upper = path.join(project, "AGENTS.md");
    const marker = path.join(parent, ".git");
    await fs.writeFile(legacy, "current");
    await fs.writeFile(upper, "rules");
    if (mode === "solo") await fs.rmdir(path.join(project, ".git"));
    if (mode === "worktree") await fs.writeFile(marker, "gitdir: old");
    const request = await target();
    const plan = unwrap(await engine.prepare(request, source));
    const inspect = request.inspect;
    let armed = false, calls = 0;
    request.inspect = async (folder, options) => {
      const current = await inspect(folder, options);
      if (options?.overrideStart && (await fs.readdir(root)).some(file => file.endsWith(".tmp"))) armed = true;
      return current;
    };
    request.active = () => {
      if (armed && ++calls === 2) {
        if (mode === "preferred") writeFileSync(destination, "new owner", { flag: "wx", encoding: "utf8" });
        if (mode === "upper") writeFileSync(upper, "other", "utf8");
        if (mode === "marker" || mode === "solo") mkdirSync(marker);
        if (mode === "worktree") writeFileSync(marker, "gitdir: new", "utf8");
      }
      return true;
    };
    expect(await plan.commit()).toEqual({ ok: false, reason: "targetChanged" });
    expect(await fs.readFile(legacy, "utf8")).toBe("current");
    if (mode === "preferred") expect(await fs.readFile(destination, "utf8")).toBe("new owner");
  },
);
