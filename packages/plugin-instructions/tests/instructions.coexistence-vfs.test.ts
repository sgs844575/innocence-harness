// 并存说明的「文件系统无关」覆盖：win32 大小写不敏感，真实文件最多构造两个
// 不同候选，多行 ignored 行序与 R-37 的 realpath 失败分支无法用真实文件复现。
// 这里用 vi.mock 把 node:fs/promises 换成虚拟文件系统（仅 stat/readFile/realpath，
// 与插件实际用到的面一致），在任意平台钉住：ignored 候选序、多行说明拼装、
// realpath 取不到时少报不误报（R-37）、其他候选之间的 realpath 去重。
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageProcessor } from "@innocenceharness/harness-session";
import { createInstructionsPlugin, readInstructionFile } from "../src";

const vfs = vi.hoisted(() => {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  const reals = new Map<string, string>();
  const realFail = new Set<string>();
  const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  return {
    files,
    dirs,
    reals,
    realFail,
    reset() {
      files.clear();
      dirs.clear();
      reals.clear();
      realFail.clear();
    },
    api: {
      stat: async (p: string) => {
        if (dirs.has(p)) return { isFile: () => false };
        if (files.has(p)) return { isFile: () => true };
        throw enoent();
      },
      readFile: async (p: string) => {
        if (files.has(p)) return files.get(p)!;
        throw enoent();
      },
      realpath: async (p: string) => {
        if (realFail.has(p)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        if (reals.has(p)) return reals.get(p)!;
        if (files.has(p) || dirs.has(p)) return p;
        throw enoent();
      },
    },
  };
});

vi.mock("node:fs/promises", () => ({ default: vfs.api }));

const ROOT = path.resolve("virtual-ws");
const at = (name: string) => path.join(ROOT, name);
function add(name: string, content: string, real?: string): void {
  vfs.files.set(at(name), content);
  if (real !== undefined) vfs.reals.set(at(name), real);
}
const note = (other: string, loaded: string) =>
  `Note: ${other} also exists at the workspace root but is not loaded; only ${loaded} is used as workspace instructions. Do not read or follow the other file unless the user asks.`;

function partsOfRoot(): Promise<string[]> {
  const plugin = createInstructionsPlugin({
    getWorkspaceRoot: () => ROOT,
    now: () => new Date("2026-09-23T14:05:33"),
    platform: "win32",
  });
  const processors: MessageProcessor[] = [];
  plugin.apply({ session: { registerProcessor: (p: MessageProcessor) => processors.push(p) } } as never);
  const message = { role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] };
  return processors[0]!.process(message as never, {
    provider: { id: "test" },
    signal: new AbortController().signal,
    scope: { sessionId: "s" },
  } as never).then((m) => m.parts.map((p) => (p as { text: string }).text));
}

beforeEach(() => vfs.reset());

describe("coexistence notice on a virtual case-sensitive filesystem", () => {
  it("lists ignored candidates in load order and joins one note line per candidate", async () => {
    add("AGENTS.md", "plural");
    add("agents.md", "plural-lower");
    add("AGENT.md", "canonical");
    add("agent.md", "singular-lower");
    expect(await readInstructionFile(ROOT)).toEqual({
      fileName: "AGENTS.md",
      content: "plural",
      ignored: ["agents.md", "AGENT.md", "agent.md"],
    });
    const parts = await partsOfRoot();
    expect(parts).toHaveLength(4);
    expect(parts[2]).toContain("Workspace instructions loaded from AGENTS.md");
    expect(parts[2]).not.toContain("Note:");
    expect(parts[3]).toBe([
      note("agents.md", "AGENTS.md"),
      note("AGENT.md", "AGENTS.md"),
      note("agent.md", "AGENTS.md"),
    ].join("\n"));
  });

  it("reports no coexistence when the loaded file's realpath cannot be resolved (R-37)", async () => {
    add("AGENTS.md", "plural");
    add("AGENT.md", "canonical");
    vfs.realFail.add(at("AGENTS.md"));
    expect(await readInstructionFile(ROOT)).toEqual({
      fileName: "AGENTS.md",
      content: "plural",
      ignored: [],
    });
    const parts = await partsOfRoot();
    expect(parts).toHaveLength(3);
    expect(parts.join("\n")).not.toContain("Note:");
  });

  it("drops only the candidate whose realpath cannot be resolved (R-37)", async () => {
    add("AGENTS.md", "plural");
    add("agents.md", "plural-lower");
    add("AGENT.md", "canonical");
    add("agent.md", "singular-lower");
    vfs.realFail.add(at("AGENT.md"));
    expect(await readInstructionFile(ROOT)).toEqual({
      fileName: "AGENTS.md",
      content: "plural",
      ignored: ["agents.md", "agent.md"],
    });
    const parts = await partsOfRoot();
    expect(parts[3]).toBe([note("agents.md", "AGENTS.md"), note("agent.md", "AGENTS.md")].join("\n"));
  });

  it("deduplicates other candidates sharing a realpath, keeping load order", async () => {
    add("AGENTS.md", "plural");
    add("agents.md", "plural-lower");
    add("AGENT.md", "canonical", "R-singular");
    add("agent.md", "singular-lower", "R-singular");
    expect(await readInstructionFile(ROOT)).toEqual({
      fileName: "AGENTS.md",
      content: "plural",
      ignored: ["agents.md", "AGENT.md"],
    });
    const parts = await partsOfRoot();
    expect(parts[3]).toBe([note("agents.md", "AGENTS.md"), note("AGENT.md", "AGENTS.md")].join("\n"));
  });
});