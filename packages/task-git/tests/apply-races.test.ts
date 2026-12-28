import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createGitAdapter, type ApplyJournalDto } from "../src/index.ts";
import { createGitFixture, track } from "./fixtures.ts";

const hash = (value: Uint8Array | null) => value === null ? null : createHash("sha256").update(value).digest("hex");
const bytes = (n: number) => Buffer.from([0, n, 255]);
const original = bytes(1);
const incoming = bytes(2);
const manual = bytes(3);

describe("隔离任务落盘期间的冲突", () => {
  it("不能以仓库元数据目录作为基线还原根", async () => {
    const { root } = track(await createGitFixture({ committed: { tracked: "keep" } }));
    const metadata = path.join(root, "child", ".GiT");
    await fs.mkdir(metadata, { recursive: true });
    const index = path.join(metadata, "index");
    await fs.writeFile(index, original);
    const input = {
      mode: "baseline" as const, root: metadata, readContent: async () => incoming,
      files: [{ path: "index", expectedHash: hash(original), restoreHash: hash(incoming) }],
    };
    await expect(createGitAdapter().applyAccepted(input)).rejects.toThrow(/unsafe/i);
    expect(await fs.readFile(index)).toEqual(original);
  }, 60_000);

  it("子目录提交以项目为界，返回项目相对路径，恢复日志保留完整边界", async () => {
    const { root } = track(await createGitFixture({ committed: { "asset.bin": "root", "dir/sub/asset.bin": "item" } }));
    const adapter = createGitAdapter();
    const logs: ApplyJournalDto[] = [];
    const input = {
      mode: "isolated" as const, root, projectPath: "dir/sub",
      files: [{ path: "asset.bin", baseHash: hash(Buffer.from("item")), incomingHash: hash(incoming) }],
      readContent: async () => incoming,
      journal: {
        backup: async (_: string, buffer: Uint8Array) => hash(buffer)!,
        async write(record: ApplyJournalDto) { logs.push(structuredClone(record)); },
      },
    };
    await expect(adapter.preflightApply(input)).resolves.toMatchObject({ clean: true });
    await expect(adapter.applyAccepted(input)).resolves.toEqual({ applied: ["asset.bin"], conflicts: [] });
    expect(await fs.readFile(path.join(root, "asset.bin"), "utf8")).toBe("root");
    expect(await fs.readFile(path.join(root, "dir/sub/asset.bin"))).toEqual(incoming);
    expect(logs.at(-1)).toMatchObject({ committed: true, entries: [{ path: "dir/sub/asset.bin" }] });
    await fs.writeFile(path.join(root, "dir/sub/asset.bin"), manual);
    expect((await adapter.preflightApply(input)).conflicts[0]).toMatchObject({ path: "asset.bin", actual: hash(manual) });
    await expect(adapter.preflightApply({ ...input, projectPath: "../outside" })).rejects.toThrow();
  }, 60_000);

  it.each(["create", "replace", "remove"])("%s 在日志落盘后仍检查原工作区，任何冲突整批不写", async (op) => {
    const { root } = track(await createGitFixture({ committed: { tracked: "keep" } }));
    const a = path.join(root, "a.bin");
    const b = path.join(root, "b.bin");
    await fs.writeFile(a, original);
    if (op !== "create") await fs.writeFile(b, original);
    const index = await fs.readFile(path.join(root, ".git", "index"));
    const before = op === "create" ? null : hash(original);
    const logs: ApplyJournalDto[] = [];
    const rename = vi.spyOn(fs, "rename");
    try {
      const result = await createGitAdapter().applyAccepted({
        root, mode: "isolated", readContent: async () => incoming,
        files: [
          { path: "a.bin", baseHash: hash(original), incomingHash: hash(incoming) },
          { path: "b.bin", baseHash: before, incomingHash: op === "remove" ? null : hash(incoming) },
        ],
        journal: {
          backup: async (_, buffer) => hash(buffer)!,
          async write(entry) {
            logs.push(structuredClone(entry));
            if (logs.length === 1) await fs.writeFile(b, manual);
          },
        },
      });
      expect(result).toEqual({ applied: [], conflicts: [{ path: "b.bin", expected: before, actual: hash(manual) }] });
      expect(rename).not.toHaveBeenCalled();
      expect(logs.at(-1)).toMatchObject({ committed: true, entries: [] });
      expect(await fs.readFile(a)).toEqual(original);
      expect(await fs.readFile(b)).toEqual(manual);
      expect(await fs.readFile(path.join(root, ".git", "index"))).toEqual(index);
    } finally {
      rename.mockRestore();
    }
  }, 60_000);

  it.each([false, true])("后续文件发生冲突只回滚仍由此次写入的文件，前项另有手改 %s", async (edited) => {
    const { root } = track(await createGitFixture({ committed: { tracked: "keep" } }));
    const files = ["a.bin", "b.bin", "c.bin", "d.bin"];
    for (const file of files.slice(1)) await fs.writeFile(path.join(root, file), original);
    const logs: ApplyJournalDto[] = [];
    const result = await createGitAdapter().applyAccepted({
      root, mode: "isolated", readContent: async () => incoming,
      files: files.map((file, i) => ({
        path: file, baseHash: i === 0 ? null : hash(original), incomingHash: i === 1 ? null : hash(incoming),
      })),
      journal: {
        backup: async (_, buffer) => hash(buffer)!,
        async write(entry) {
          logs.push(structuredClone(entry));
          if (logs.length === 4) {
            if (edited) await fs.writeFile(path.join(root, "c.bin"), manual);
            await fs.writeFile(path.join(root, "d.bin"), manual);
          }
        },
      },
    });
    expect(result.applied).toEqual([]);
    expect(result.conflicts.map((item) => item.path)).toEqual(edited ? ["d.bin", "c.bin"] : ["d.bin"]);
    await expect(fs.stat(path.join(root, "a.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(root, "b.bin"))).toEqual(original);
    expect(await fs.readFile(path.join(root, "c.bin"))).toEqual(edited ? manual : original);
    expect(await fs.readFile(path.join(root, "d.bin"))).toEqual(manual);
    expect(logs.at(-1)).toMatchObject({ committed: true, entries: [] });
  }, 60_000);

  it("隔离写入重试前复查目标，保留占用期间出现的手改", async () => {
    const { root } = track(await createGitFixture({ committed: { tracked: "keep" } }));
    const file = path.join(root, "item.bin");
    await fs.writeFile(file, original);
    const rename = vi.spyOn(fs, "rename").mockImplementationOnce(async () => {
      await fs.writeFile(file, manual);
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    });
    try {
      const result = await createGitAdapter().applyAccepted({
        root, mode: "isolated", readContent: async () => incoming,
        files: [{ path: "item.bin", baseHash: hash(original), incomingHash: hash(incoming) }],
      });
      expect(result.conflicts).toEqual([{ path: "item.bin", expected: hash(original), actual: hash(manual) }]);
      expect(await fs.readFile(file)).toEqual(manual);
      expect(rename).toHaveBeenCalledOnce();
    } finally {
      rename.mockRestore();
    }
  }, 60_000);

  it("提交日志前发现首项又被修改，保留手改并撤回本批其他写入", async () => {
    const { root } = track(await createGitFixture({ committed: { tracked: "keep" } }));
    const files = ["first.bin", "second.bin"];
    for (const file of files) await fs.writeFile(path.join(root, file), original);
    let injected = false;
    const result = await createGitAdapter().applyAccepted({
      root, mode: "isolated", readContent: async () => incoming,
      files: files.map((file) => ({ path: file, baseHash: hash(original), incomingHash: hash(incoming) })),
      journal: {
        backup: async (_, buffer) => hash(buffer)!,
        async write(entry) {
          if (!injected && entry.entries[0]?.applied) {
            injected = true;
            await fs.writeFile(path.join(root, "first.bin"), manual);
          }
        },
      },
    });
    expect(result).toEqual({ applied: [], conflicts: [{ path: "first.bin", expected: hash(incoming), actual: hash(manual) }] });
    expect(await fs.readFile(path.join(root, "first.bin"))).toEqual(manual);
    expect(await fs.readFile(path.join(root, "second.bin"))).toEqual(original);
  }, 60_000);
});
