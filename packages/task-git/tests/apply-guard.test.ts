import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitAdapter, sha256, type ApplyGuard, type BaselineApplyInput } from "../src/index.ts";

const original = Buffer.from("existing");
const incoming = Buffer.from("restore");
const expected = sha256(original);
const desired = sha256(incoming);
const adapter = createGitAdapter();
const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function fixture(names = ["a", "b"], missing = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "protected-apply-")));
  roots.push(root);
  const file = (name: string) => path.join(root, name);
  if (!missing) {
    for (const name of names) {
      await fs.mkdir(path.dirname(file(name)), { recursive: true });
      await fs.writeFile(file(name), original);
    }
  }
  const read = vi.fn<ApplyGuard["read"]>(async (name) => {
    const handle = await fs.open(file(name), "r").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!handle) return null;
    try {
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  });
  const beforeReplace = vi.fn<ApplyGuard["beforeReplace"]>(async () => {});
  const input: BaselineApplyInput = {
    mode: "baseline", root, files: names.map((name) => ({ path: name, expectedHash: missing ? null : expected, restoreHash: desired })),
    readContent: async () => incoming,
    guard: { read, beforeReplace },
    journal: { backup: async (_, bytes) => sha256(bytes), write: async () => {} },
  };
  return { file, root, input, read, beforeReplace };
}

describe("受限基线写入", () => {
  it("预检、准备、逐项、最终检查和回滚均通过注入读取，不退回无界文件读取", async () => {
    const { read, input, file, beforeReplace } = await fixture();
    const direct = vi.spyOn(fs, "readFile").mockRejectedValue(new Error("Unexpected read"));
    expect((await adapter.preflightApply(input)).clean).toBe(true);
    expect(read.mock.calls.map(([name]) => name)).toEqual(["a", "b"]);
    expect(beforeReplace).not.toHaveBeenCalled();
    beforeReplace.mockImplementation(async (name, first) => {
      if (name === "b") throw new Error("Denied");
      expect(first).toBe(true);
    });
    await expect(adapter.applyAccepted(input)).rejects.toThrow("Denied");
    expect(direct).not.toHaveBeenCalled();
    expect(read.mock.calls.filter(([name]) => name === "a").length).toBeGreaterThanOrEqual(6);
    expect(beforeReplace.mock.calls.at(-1)).toEqual(["b", false]);
    direct.mockRestore();
    expect(await fs.readFile(file("a"))).toEqual(original);
    expect(await fs.readFile(file("b"))).toEqual(original);
  });

  it("超限拒绝不可降级，投影到另一个项目目录的调用不可绕过检查", async () => {
    const { input, read, root } = await fixture();
    read.mockRejectedValue(new Error("Over limit"));
    await expect(adapter.preflightApply(input)).rejects.toThrow("Over limit");
    await expect(adapter.applyAccepted(input)).rejects.toThrow("Over limit");
    await fs.mkdir(path.join(root, "sub"));
    await expect(adapter.applyAccepted({ ...input, projectPath: "sub" })).rejects.toThrow();
  });

  it("同一缺失父目录下的两项共用本次安全创建的目录，落盘与建目录前都复核", async () => {
    const names = ["new/sub/a", "new/sub/b"];
    const { file, input, beforeReplace } = await fixture(names, true);
    const phases: string[] = [];
    beforeReplace.mockImplementation(async (name, first) => {
      expect(first).toBe(name === names[0]);
      const entries = await fs.readdir(file("new/sub")).catch(() => null);
      if (!entries) phases.push("missing");
      else if (entries.some((entry) => entry.endsWith(".tmp"))) phases.push(name);
    });
    expect(await adapter.applyAccepted(input)).toEqual({ applied: names, conflicts: [] });
    expect(phases).toEqual(expect.arrayContaining(["missing", ...names]));
    for (const name of names) expect(await fs.readFile(file(name))).toEqual(incoming);
  });

  it("备份之后权限变化，创建缺失目录之前停止", async () => {
    const { input, root, beforeReplace } = await fixture(["new/a"], true);
    let backed = false;
    input.journal!.write = async () => { backed = true; };
    beforeReplace.mockImplementation(async () => {
      if (backed) throw new Error("Denied");
    });
    await expect(adapter.applyAccepted(input)).rejects.toThrow("Denied");
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("外部刚创建同名目录时不接管它", async () => {
    const { input, file } = await fixture(["new/a"], true);
    input.readContent = async () => {
      await fs.mkdir(file("new"));
      return incoming;
    };
    await expect(adapter.applyAccepted(input)).rejects.toThrow();
    expect(await fs.readdir(file("new"))).toEqual([]);
  });

  it.each(["directory", "file"])("准备时用相同字节替换 %s 也不能继续", async (kind) => {
    const { input, file } = await fixture(["sub/a"]);
    input.readContent = async () => {
      if (kind === "directory") {
        await fs.rename(file("sub"), file("previous"));
        await fs.mkdir(file("sub"));
      } else {
        await fs.rename(file("sub/a"), file("previous"));
      }
      await fs.writeFile(file("sub/a"), original);
      return incoming;
    };
    await expect(adapter.applyAccepted(input)).rejects.toThrow();
    expect(await fs.readFile(file("sub/a"))).toEqual(original);
  });

  it.each(["directory", "file", "readonly"])("拒绝后不回滚到已替换或只读的 %s，其他安全项仍回滚", async (kind) => {
    const { input, file, beforeReplace } = await fixture(["a", "sub/b", "c"]);
    beforeReplace.mockImplementation(async (name) => {
      if (name !== "c") return;
      if (kind === "directory") {
        await fs.rename(file("sub"), file("previous"));
        await fs.mkdir(file("sub"));
        await fs.writeFile(file("sub/b"), incoming);
      } else if (kind === "file") {
        await fs.rename(file("sub/b"), file("previous"));
        await fs.writeFile(file("sub/b"), incoming);
      } else {
        await fs.chmod(file("sub/b"), 0o444);
      }
      throw new Error("Denied");
    });
    try {
      await expect(adapter.applyAccepted(input)).rejects.toThrow();
      expect(await fs.readFile(file("sub/b"))).toEqual(incoming);
      expect(await fs.readFile(file("a"))).toEqual(original);
      expect(await fs.readFile(file("c"))).toEqual(original);
      if (kind === "readonly") expect((await fs.stat(file("sub/b"))).mode & 0o222).toBe(0);
    } finally {
      if (kind === "readonly") await fs.chmod(file("sub/b"), 0o644);
    }
  });

  it("首项临时文件已经写稳时最后一项再手改，拒绝整组替换", async () => {
    const { root, input, file, beforeReplace } = await fixture();
    const rename = vi.spyOn(fs, "rename");
    beforeReplace.mockImplementation(async (name, first) => {
      if (first && name === "a" && (await fs.readdir(root)).some((entry) => entry.endsWith(".tmp"))) {
        await fs.writeFile(file("b"), "manual");
      }
    });
    const result = await adapter.applyAccepted(input);
    expect(result.conflicts.map((item) => item.path)).toEqual(["b"]);
    expect(rename).not.toHaveBeenCalled();
    expect(await fs.readFile(file("a"))).toEqual(original);
    expect(await fs.readFile(file("b"), "utf8")).toBe("manual");
  });

  it("重试替换前重新审批，不把被调包的同名临时文件写入目标或当作垃圾清理", async () => {
    const { root, input, file, beforeReplace } = await fixture(["a"]);
    let stage: string | undefined;
    let retried = false;
    const rename = vi.spyOn(fs, "rename").mockImplementationOnce(async (from) => {
      stage = String(from);
      throw Object.assign(new Error("Busy"), { code: "EBUSY" });
    });
    beforeReplace.mockImplementation(async () => {
      if (!stage) return;
      retried = true;
      await fs.rename(stage, file("kept"));
      await fs.writeFile(stage, "manual");
    });
    await expect(adapter.applyAccepted(input)).rejects.toThrow();
    expect(retried).toBe(true);
    expect(rename.mock.calls.filter(([, to]) => to === file("a"))).toHaveLength(1);
    expect(await fs.readFile(file("a"))).toEqual(original);
    expect(await fs.readFile(stage!, "utf8")).toBe("manual");
    expect(await fs.readdir(root)).toContain("kept");
  });

  it("删除也须逐次授权；中途拒绝时恢复前项，回滚不再申请授权", async () => {
    const { file, input, beforeReplace } = await fixture();
    input.files = input.files.map((entry) => ({ ...entry, restoreHash: null }));
    let blocked = false;
    beforeReplace.mockImplementation(async (name) => {
      if (blocked || name === "b") {
        blocked = true;
        throw new Error("Denied");
      }
    });
    await expect(adapter.applyAccepted(input)).rejects.toThrow("Denied");
    expect(beforeReplace.mock.calls.at(-1)).toEqual(["b", false]);
    for (const name of ["a", "b"]) expect(await fs.readFile(file(name))).toEqual(original);
  });

  it("禁止变更只读目标的权限", async () => {
    const { file, input } = await fixture(["a"]);
    await fs.chmod(file("a"), 0o444);
    const chmod = vi.spyOn(fs, "chmod");
    try {
      await expect(adapter.applyAccepted(input)).rejects.toThrow();
      expect(chmod).not.toHaveBeenCalled();
      expect(await fs.readFile(file("a"))).toEqual(original);
    } finally {
      chmod.mockRestore();
      await fs.chmod(file("a"), 0o644);
    }
  });

  it.each(["mkdir", "unlink", "rename", "retry"])("%s 前最后一次异步读取使审批失效，阻止替换但允许回滚", async (op) => {
    const nested = op === "mkdir";
    const target = nested ? "new/b" : "b";
    const { root, file, input, read, beforeReplace } = await fixture(["a"]);
    if (!nested) await fs.writeFile(file(target), original);
    input.files = [...input.files, { path: target, expectedHash: nested ? null : expected, restoreHash: op === "unlink" ? null : desired }];
    let active = true;
    let armed = false;
    let attempts = 0;
    input.guard!.active = () => active;
    const rename = fs.rename;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === file(target)) {
        attempts++;
        if (op === "retry" && attempts === 1) throw Object.assign(new Error("Busy"), { code: "EBUSY" });
      }
      await rename(from, to);
    });
    beforeReplace.mockImplementation(async (name) => {
      if (name === target && (op !== "retry" || attempts === 1)) armed = true;
    });
    const readOriginal = read.getMockImplementation()!;
    read.mockImplementation(async (name) => {
      const data = await readOriginal(name);
      if (armed) active = false;
      return data;
    });
    await expect(adapter.applyAccepted(input)).rejects.toThrow();
    expect(active).toBe(false);
    expect(attempts).toBe(op === "retry" ? 1 : 0);
    expect(await fs.readFile(file("a"))).toEqual(original);
    if (nested) expect(await fs.readdir(root)).toEqual(["a"]);
    else expect(await fs.readFile(file(target))).toEqual(original);
  });
});

describe("受限单文件独占新建", () => {
  it("默认基线事务走原替换路径，仅显式启用时使用不覆盖发布", async () => {
    const first = await fixture(["a"], true);
    const second = await fixture(["b"], true);
    second.input.guard!.exclusiveCreate = true;
    const link = vi.spyOn(fs, "link");
    const rename = vi.spyOn(fs, "rename");
    await adapter.applyAccepted(first.input);
    expect(link).not.toHaveBeenCalled();
    expect(rename).toHaveBeenCalledOnce();
    expect(await adapter.applyAccepted(second.input)).toEqual({ applied: ["b"], conflicts: [] });
    expect(link).toHaveBeenCalledOnce();
    expect(rename).toHaveBeenCalledOnce();
    expect((await fs.stat(second.file("b"))).nlink).toBe(1);
    expect(await fs.readFile(second.file("b"))).toEqual(incoming);
    expect(await fs.readdir(second.root)).toEqual(["b"]);
  });

  it("独占新建不得隐式退回既有文件覆盖", async () => {
    const { input, file } = await fixture(["a"]);
    input.guard!.exclusiveCreate = true;
    await expect(adapter.applyAccepted(input)).rejects.toThrow();
    expect(await fs.readFile(file("a"))).toEqual(original);
  });

  it("授权后其他写入抢先创建时保留该文件，清理自己的临时原件", async () => {
    const { input, file, root } = await fixture(["a"], true);
    input.guard!.exclusiveCreate = true;
    const link = fs.link;
    vi.spyOn(fs, "link").mockImplementationOnce(async (from, to) => {
      await fs.writeFile(to, "manual", { flag: "wx" });
      await link(from, to);
    });
    await expect(adapter.applyAccepted(input)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(file("a"), "utf8")).toBe("manual");
    expect(await fs.readdir(root)).toEqual(["a"]);
  });

  it.each(["temp", "target", "denied"])("发布后清理遇到 %s 时不能删用户替换物或猜测回滚", async mode => {
    const { input, file } = await fixture(["a"], true);
    input.guard!.exclusiveCreate = true;
    const link = fs.link;
    let staging = "";
    vi.spyOn(fs, "link").mockImplementationOnce(async (from, to) => {
      await link(from, to);
      staging = String(from);
      if (mode === "denied") return;
      const changed = mode === "temp" ? from : to;
      await fs.rename(changed, file("kept"));
      await fs.writeFile(changed, "manual", { flag: "wx" });
    });
    const unlink = vi.spyOn(fs, "unlink");
    if (mode === "denied") unlink.mockRejectedValueOnce(new Error("Busy"));
    await expect(adapter.applyAccepted(input)).rejects.toThrow();
    expect(unlink).toHaveBeenCalledTimes(mode === "denied" ? 1 : 0);
    expect(await fs.readFile(staging, "utf8")).toBe(mode === "temp" ? "manual" : "restore");
    expect(await fs.readFile(file("a"), "utf8")).toBe(mode === "target" ? "manual" : "restore");
    if (mode !== "denied") expect(await fs.readFile(file("kept"))).toEqual(incoming);
  });
});
