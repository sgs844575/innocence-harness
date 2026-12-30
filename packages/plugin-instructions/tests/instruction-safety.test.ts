import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { inspectInstructions } from "../src";
import { put, tree } from "./layer-fixture";

describe("路径与受限读取", () => {
  it("不沿祖先连接点或 .git 链接寻找外部规则", async () => {
    const { base, repo, parent, start } = await tree();
    await put(start, "local");
    await put(repo, "private");
    await fs.mkdir(path.join(repo, ".git"));
    const alias = path.join(base, "alias");
    await fs.symlink(parent, alias, "junction");
    const opened = vi.spyOn(fs, "open");
    const bad = await inspectInstructions(path.join(alias, "workspace"));
    expect(bad.report).toMatchObject({ boundary: "restricted", layers: [{ state: "blocked" }] });
    expect(bad.envelope).toBeUndefined();
    expect(opened).not.toHaveBeenCalled();
    await fs.symlink(repo, path.join(parent, ".git"), "junction");
    const barrier = await inspectInstructions(start);
    expect(barrier.report.boundary).toBe("restricted");
    expect(barrier.report.layers).toHaveLength(1);
    expect(barrier.envelope).not.toContain("private");
  });

  it("不打开文件链接、硬链接或目录，仍检查安全的后续候选与上层", async () => {
    const { base, repo, start } = await tree();
    await fs.mkdir(path.join(repo, ".git"));
    await put(base, "outside");
    await put(repo, "safe");
    await fs.link(path.join(base, "AGENTS.md"), path.join(start, "AGENTS.md"));
    await fs.symlink(base, path.join(start, "AGENT.md"), "junction");
    const opened = vi.spyOn(fs, "open");
    const blocked = await inspectInstructions(start);
    expect(blocked.report.layers[0].state).toBe("blocked");
    expect(blocked.report.layers[0].candidates[0].reason).toBe("unsafe");
    expect(blocked.report.layers[0].candidates[2].reason).toBe("unsafe");
    expect(blocked.envelope).toContain("safe");
    expect(blocked.envelope).not.toContain("outside");
    expect(opened.mock.calls.map(([file]) => file)).toEqual([path.join(repo, "AGENTS.md")]);
    await fs.unlink(path.join(start, "AGENT.md"));
    await fs.mkdir(path.join(start, "AGENT.md"));
    const directory = await inspectInstructions(start);
    expect(directory.report.layers[0].candidates[2].reason).toBe("notFile");
  });

  it("拒读和中途替换不使用错误内容，保留同层真实后备与其余祖先", async () => {
    const { start, parent, repo } = await tree();
    await fs.mkdir(path.join(repo, ".git"));
    await put(start, "private");
    await put(start, "legacy", "AGENT.md");
    await put(parent, "before");
    await put(repo, "ancestor");
    const original = fs.open;
    let swapped = false;
    vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
      if (file === path.join(start, "AGENTS.md")) throw Object.assign(new Error("private"), { code: "EACCES" });
      if (file === path.join(parent, "AGENTS.md") && !swapped) {
        swapped = true;
        await fs.rename(file, path.join(parent, "original"));
        await put(parent, "replacement");
      }
      return original(file, flags, mode);
    });
    const { report, envelope } = await inspectInstructions(start);
    expect(report.layers[0].candidates[0].reason).toBe("denied");
    expect(report.layers[0].candidates[2].reason).toBe("selected");
    expect(report.layers[1].candidates[0].reason).toBe("unsafe");
    expect(report.layers[1].state).toBe("blocked");
    expect(envelope).toContain("legacy");
    expect(envelope).toContain("ancestor");
    expect(envelope).not.toMatch(/private|replacement|before/);
  });

  it.each([
    Buffer.from([240, 40, 140, 40]), Buffer.from([97, 0, 98]), Buffer.from([228, 189]),
    Buffer.from([65, 1, 2, 3]), Buffer.from("file\u202econtent"),
  ])(
    "非法 UTF-8 与二进制不能注入，也不挡住合法旧名",
    async (raw) => {
      const { start } = await tree();
      await put(start, raw);
      await put(start, "fallback", "AGENT.md");
      const { report, envelope } = await inspectInstructions(start);
      expect(report.layers[0].candidates[0].reason).toBe("binary");
      expect(report.layers[0].fileName).toBe("AGENT.md");
      expect(envelope).toContain("fallback");
      expect(envelope).not.toContain("\uFFFD");
    },
  );

  it("超过上限只读取有界前缀，全白前缀无法证明完整空白", async () => {
    const { start } = await tree();
    const file = path.join(start, "AGENTS.md");
    await put(start, " ".repeat(1024 * 1024) + "not-empty");
    const original = fs.open;
    let bytes = 0;
    let largest = 0;
    let closed = false;
    vi.spyOn(fs, "open").mockImplementation(async (name, flags, mode) => {
      const handle = await original(name, flags, mode);
      if (name !== file) return handle;
      return {
        stat: handle.stat.bind(handle),
        read: async (buffer: Buffer, offset: number, length: number, position: number) => {
          bytes += length;
          largest = Math.max(largest, length);
          return handle.read(buffer, offset, length, position);
        },
        close: async () => { closed = true; await handle.close(); },
      } as typeof handle;
    });
    const { report } = await inspectInstructions(start);
    expect(report.layers[0].candidates[0]).toMatchObject({ reason: "denied", bytes: 1024 * 1024 + 9 });
    expect(report.layers[0].state).toBe("blocked");
    expect(bytes).toBe(1024 * 1024);
    expect(largest).toBeLessThanOrEqual(64 * 1024);
    expect(closed).toBe(true);
  });
});
