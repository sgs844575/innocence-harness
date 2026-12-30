import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { INSTRUCTION_MAX_BYTES as limit, inspectInstructions } from "../src";
import { put, tree } from "./layer-fixture";

describe("工作区层级与预算", () => {
  it("由近到远选择，跳过放不下的完整祖先，将剩余额度留给更远层", async () => {
    const { base, start, parent, repo } = await tree();
    await fs.mkdir(path.join(repo, ".git"));
    await put(base, "outside");
    await put(repo, "R".repeat(10 * 1024));
    await put(parent, "P".repeat(40 * 1024));
    await put(start, "S".repeat(70 * 1024));
    const opened = vi.spyOn(fs, "open");
    const { report, envelope } = await inspectInstructions(start);
    expect(report).toMatchObject({
      root: start, boundary: "repo", limit: 102400, used: 81920,
      layers: [
        { directory: start, state: "included", bytes: 71680, used: 71680 },
        { directory: parent, state: "skipped", bytes: 40960, used: 0, fileName: "AGENTS.md" },
        { directory: repo, state: "included", bytes: 10240, used: 10240 },
      ],
    });
    expect(envelope?.match(/<system-reminder>/g)).toHaveLength(1);
    expect(envelope).toMatch(/user.*(?:priority|first|precedence)/i);
    expect(envelope).toMatch(/closer|nearer|nearest/i);
    expect(envelope).toMatch(/skipped.*1 level.*budget/i);
    expect(envelope!.indexOf("SSS")).toBeLessThan(envelope!.indexOf("RRR"));
    expect(envelope).not.toMatch(/PPP|outside/);
    expect(JSON.stringify(report)).not.toMatch(/SSS|RRR|PPP/);
    expect(opened.mock.calls.map(([file]) => file)).not.toContain(path.join(base, "AGENTS.md"));
  });

  it("工作树文件和嵌套仓库均止于最近边界，不跟随其中地址", async () => {
    const { repo, parent, start } = await tree();
    await fs.mkdir(path.join(repo, ".git"));
    await put(repo, "outer");
    await put(parent, "inner");
    await put(parent, "gitdir: ../.git/worktrees/example\n", ".git");
    await put(start, "local");
    const opened = vi.spyOn(fs, "open");
    const first = await inspectInstructions(start);
    expect(first.report.boundary).toBe("worktree");
    expect(first.report.layers.map((layer) => layer.directory)).toEqual([start, parent]);
    expect(first.envelope).toMatch(/local[\s\S]*inner/);
    expect(first.envelope).not.toContain("outer");
    expect(opened.mock.calls.map(([file]) => file)).not.toContain(path.join(parent, ".git"));
    await fs.mkdir(path.join(start, ".git"));
    const second = await inspectInstructions(start);
    expect(second.report.boundary).toBe("repo");
    expect(second.report.layers).toHaveLength(1);
    expect(second.envelope).not.toContain("inner");
  });

  it("无仓库只查起点，缺失起点不会回退到当前进程目录", async () => {
    const { parent, start } = await tree();
    await put(parent, "parent file");
    const opened = vi.spyOn(fs, "open");
    const result = await inspectInstructions(start);
    expect(result.report).toMatchObject({ boundary: "solo", used: 0, layers: [{ state: "empty" }] });
    expect(result.envelope).toBeUndefined();
    expect(opened).not.toHaveBeenCalled();
    expect((await inspectInstructions("")).report.boundary).toBe("restricted");
    expect((await inspectInstructions(path.join(start, "gone"))).report.boundary).toBe("restricted");
  });

  it("用户目录也是仓库时，子工作区不自动读取其中的指令", async () => {
    const { repo, start } = await tree();
    vi.spyOn(os, "homedir").mockReturnValue(repo);
    await fs.mkdir(path.join(repo, ".git"));
    await put(repo, "home file");
    await put(start, "workspace");
    const opened = vi.spyOn(fs, "open");
    const result = await inspectInstructions(start);
    expect(result.report).toMatchObject({ boundary: "solo", layers: [{ state: "included" }] });
    expect(result.envelope).not.toContain("home file");
    expect(opened.mock.calls.map(([name]) => name)).not.toContain(path.join(repo, "AGENTS.md"));
  });

  it("显式选择用户目录时只读取该目录，不在它的祖先检查仓库", async () => {
    const { repo, parent } = await tree();
    vi.spyOn(os, "homedir").mockReturnValue(parent);
    await fs.mkdir(path.join(repo, ".git"));
    await put(repo, "external");
    await put(parent, "chosen");
    const observed = vi.spyOn(fs, "lstat");
    const result = await inspectInstructions(parent);
    expect(result.report.layers).toHaveLength(1);
    expect(result.envelope).toContain("chosen");
    expect(result.envelope).not.toContain("external");
    expect(observed.mock.calls.map(([name]) => name)).not.toContain(path.join(repo, ".git"));
  });

  it("临时会话不从自定义数据根所属仓库或其他会话取得指令", async () => {
    const { repo, start, parent } = await tree();
    await fs.mkdir(path.join(repo, ".git"));
    await fs.mkdir(path.join(parent, "sibling"));
    await put(repo, "repository");
    await put(parent, "application");
    await put(path.join(parent, "sibling"), "other session");
    await put(start, "local");
    const observed = vi.spyOn(fs, "lstat");
    const result = await inspectInstructions(start, { startOnly: true });
    expect(result.report).toMatchObject({ boundary: "solo", layers: [{ state: "included" }] });
    expect(result.envelope).toContain("local");
    expect(result.envelope).not.toMatch(/repository|application|other session/);
    const observedPaths = observed.mock.calls.map(([name]) => name);
    expect(observedPaths).not.toContain(path.join(parent, ".git"));
    expect(observedPaths).not.toContain(path.join(parent, "AGENTS.md"));
    expect(observedPaths).not.toContain(path.join(parent, "sibling", "AGENTS.md"));
    const projected = await inspectInstructions(start, {
      startOnly: true, overrideStart: { fileName: "AGENTS.md", content: Buffer.from("new") },
    });
    expect(projected.report.layers).toHaveLength(1);
    expect(projected.report.used).toBe(3);
  });

  it.each([
    { suffix: "", prefix: 102400, used: 102400, state: "included" },
    { suffix: "x", prefix: 102400, used: 102400, state: "truncated" },
    { suffix: "中", prefix: 102399, used: 102399, state: "truncated" },
    { suffix: "🌍", prefix: 102397, used: 102397, state: "truncated" },
  ])("按原始字节精确裁到完整字符（$suffix）", async ({ suffix, prefix, used, state }) => {
    const { start } = await tree();
    const text = "a".repeat(prefix) + suffix;
    await put(start, text);
    const result = await inspectInstructions(start);
    expect(result.report.layers[0]).toMatchObject({ bytes: Buffer.byteLength(text), state, used });
    expect(result.report.used).toBe(used);
    expect(result.envelope).toContain("a".repeat(used));
    expect(result.envelope).not.toContain("\uFFFD");
    expect(result.envelope!.includes("[Truncated:")).toBe(state === "truncated");
  });

  it("起点为空时祖先仍必须整份容纳，不因同层更低优先级文件更小而换选", async () => {
    const { start, parent, repo } = await tree();
    await fs.mkdir(path.join(repo, ".git"));
    await put(parent, "P".repeat(limit + 1));
    await put(parent, "small", "AGENT.md");
    await put(repo, "fits");
    const { report, envelope } = await inspectInstructions(start);
    expect(report.layers.map((layer) => layer.state)).toEqual(["empty", "skipped", "included"]);
    expect(report.layers[1].candidates[2].reason).toBe("lower");
    expect(envelope).toContain("fits");
    expect(envelope).not.toContain("small");
  });

  it("保持 UTF-8 原始 BOM、换行、缩进和大小写，大小写别名不重复计费", async () => {
    const { start } = await tree();
    const text = "\uFEFF  rule\r\n  任务\r\n";
    await put(start, text, "agents.md");
    const { report, envelope } = await inspectInstructions(start);
    expect(report.layers[0].fileName).toBe("agents.md");
    expect(report.used).toBe(Buffer.byteLength(text));
    expect(envelope).toContain(text);
    const candidates = report.layers[0].candidates;
    const insensitive = await fs.lstat(path.join(start, "AGENTS.md")).then(() => true, () => false);
    expect(candidates.slice(0, 2).map((row) => row.reason))
      .toEqual(insensitive ? ["selected", "alias"] : ["missing", "selected"]);
  });
});

describe("模拟导入与真实修订", () => {
  it("覆盖仅限起点，按模拟总字节核对祖先变化，不写文件或改变真实结果", async () => {
    const { start, repo, parent } = await tree();
    await fs.mkdir(path.join(repo, ".git"));
    await put(parent, "P".repeat(50 * 1024));
    await put(start, "real", "agent.md");
    const real = await inspectInstructions(start);
    const options = { overrideStart: { fileName: "agent.md", content: Buffer.from("N".repeat(60 * 1024)) } };
    const preview = await inspectInstructions(start, options);
    expect(preview.revision).not.toBe(real.revision);
    expect(preview.report.layers[0]).toMatchObject({ state: "included", fileName: "agent.md", used: 60 * 1024 });
    expect(preview.report.layers[1].state).toBe("skipped");
    expect(preview.envelope).not.toContain("real");
    expect((await inspectInstructions(start, options)).revision).toBe(preview.revision);
    expect(preview.report.layers[0].candidates.filter((row) => row.reason === "lower")).toEqual([]);
    expect(preview.report.layers[0].candidates.map((row) => row.reason))
      .toEqual(real.report.layers[0].candidates.map((row) => row.reason));
    expect(await inspectInstructions(start)).toEqual(real);
    await put(start, "temporary", "transaction.tmp");
    expect((await inspectInstructions(start)).revision).toBe(real.revision);
    await put(start, "other", "AGENTS.md");
    expect((await inspectInstructions(start, options)).revision).not.toBe(preview.revision);
    expect((await inspectInstructions(start)).revision).not.toBe(real.revision);
  });

  it("目标临时移到备份名后可用同一模拟签名核对其余候选与祖先", async () => {
    const { start, repo } = await tree();
    await fs.mkdir(path.join(repo, ".git"));
    await put(start, "real", "agents.md");
    await put(start, "ignored", "AGENT.md");
    await put(repo, "ancestor");
    const overrideStart = { fileName: "agents.md", content: Buffer.from("real\nproposed") };
    const preview = await inspectInstructions(start, { overrideStart });
    await fs.rename(path.join(start, "agents.md"), path.join(start, "backup.tmp"));
    const moved = await inspectInstructions(start, { overrideStart });
    expect(moved).toEqual(preview);
    await put(start, "ignored-but-changed", "AGENT.md");
    expect((await inspectInstructions(start, { overrideStart })).revision).not.toBe(moved.revision);
  });

  it.each(["AGENTS.md", "agents.md", "AGENT.md", "agent.md"])(
    "新建或替换 %s 后真实报告、注入和预演完全一致",
    async (fileName) => {
      const { start, repo } = await tree();
      await fs.mkdir(path.join(repo, ".git"));
      await put(repo, "ancestor");
      for (const text of ["created\r\n", "created\r\nappended\n"]) {
        const overrideStart = { fileName, content: Buffer.from(text) };
        const simulated = await inspectInstructions(start, { overrideStart });
        await put(start, text, fileName);
        const real = await inspectInstructions(start);
        expect(simulated.report).toEqual(real.report);
        expect(simulated.envelope).toBe(real.envelope);
      }
    },
  );

  it("新建预演接受完整来源和目标加换行，裁切后仍校验未注入内容，拒绝越界模拟", async () => {
    const { start } = await tree();
    const content = Buffer.from("x".repeat(512 * 1024 + 2));
    const overrideStart = { fileName: "AGENTS.md", content };
    const a = await inspectInstructions(start, { overrideStart });
    expect(a.report.layers[0]).toMatchObject({ fileName: "AGENTS.md", state: "truncated", used: limit });
    content[content.length - 1] = 89;
    const b = await inspectInstructions(start, { overrideStart });
    expect(b.envelope).toBe(a.envelope);
    expect(b.revision).not.toBe(a.revision);
    expect(await fs.readdir(start)).toEqual([]);
    await expect(inspectInstructions(start, {
      overrideStart: { fileName: "../AGENTS.md", content },
    })).rejects.toThrow();
  });

  it("检查开始即冻结模拟输入，不受异步期间调用方修改影响", async () => {
    const { start } = await tree();
    const content = Buffer.from("original");
    const running = inspectInstructions(start, { overrideStart: { fileName: "AGENTS.md", content } });
    content.fill(0);
    expect((await running).envelope).toContain("original");
  });

  it.runIf(process.platform === "win32")("真实混合大小写旧名模拟前后都按磁盘拼法", async () => {
    const { start } = await tree();
    const fileName = "AgentS.MD";
    await put(start, "original", fileName);
    const overrideStart = { fileName, content: Buffer.from("original\nextra") };
    const before = await inspectInstructions(start, { overrideStart });
    expect(before.report.layers[0].fileName).toBe(fileName);
    await fs.rename(path.join(start, fileName), path.join(start, "paused"));
    const moved = await inspectInstructions(start, { overrideStart });
    expect(before).toEqual(moved);
  });

  it("同字节替换文件、同名更换目录会使修订失效", async () => {
    const { start, parent } = await tree();
    await put(start, "same");
    const initial = await inspectInstructions(start);
    await fs.rename(path.join(start, "AGENTS.md"), path.join(start, "old"));
    await put(start, "same");
    const swapped = await inspectInstructions(start);
    expect(swapped.revision).not.toBe(initial.revision);
    await fs.rename(start, path.join(parent, "previous"));
    await fs.mkdir(start);
    await fs.rename(path.join(parent, "previous", "AGENTS.md"), path.join(start, "AGENTS.md"));
    expect((await inspectInstructions(start)).revision).not.toBe(swapped.revision);
  });

  it("收到中止时不读取或泄露正文", async () => {
    const { start } = await tree();
    const opened = vi.spyOn(fs, "open");
    const stop = new AbortController();
    stop.abort();
    await expect(inspectInstructions(start, { signal: stop.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(opened).not.toHaveBeenCalled();
  });
});
