import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MessageProcessor } from "@innocenceharness/harness-session";
import {
  INSTRUCTION_FILE_CANDIDATES,
  INSTRUCTION_MAX_BYTES,
  buildEnvironmentEnvelope,
  buildInstructionEnvelope,
  capInstructionContent,
  createInstructionsPlugin,
  describeCommandShell,
  osLabel,
  readInstructionFile,
} from "../src";

const tmpDirs: string[] = [];
async function tmpRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "instructions-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function makeMessage(text: string) {
  return { role: "user" as const, parts: [{ type: "text" as const, text }] };
}
function makeContext(sessionId = "s") {
  return {
    provider: { id: "test" },
    signal: new AbortController().signal,
    scope: { sessionId },
  } as never;
}
const partsOf = (m: { parts: Array<{ type: string; text?: string }> }) => m.parts.map((p) => (p as { text: string }).text);
const coexistenceNote = (other: string, loaded: string) =>
  `Note: ${other} also exists at the workspace root but is not loaded; only ${loaded} is used as workspace instructions. Do not read or follow the other file unless the user asks.`;

function processorsOf(
  root: () => string | undefined,
  isContinuation?: () => boolean,
  shell?: () => { file: string; args: readonly string[] } | undefined,
): MessageProcessor[] {
  const plugin = createInstructionsPlugin({
    getWorkspaceRoot: root,
    isContinuationSession: isContinuation,
    getCommandShell: shell,
    // 固定时钟/平台缝：断言可复现。
    now: () => new Date("2026-09-23T14:05:33"),
    platform: "win32",
  });
  const processors: MessageProcessor[] = [];
  plugin.apply({ session: { registerProcessor: (p: MessageProcessor) => processors.push(p) } } as never);
  return processors;
}

describe("instruction file resolution", () => {
  it("prefers AGENTS.md over the legacy singular variant", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "AGENTS.md"), "plural", "utf8");
    await fs.writeFile(path.join(root, "AGENT.md"), "canonical", "utf8");
    expect(await readInstructionFile(root)).toEqual({
      fileName: "AGENTS.md",
      content: "plural",
      ignored: ["AGENT.md"],
    });
  });

  it("does not report a case alias of the loaded file as ignored", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "AGENTS.md"), "plural", "utf8");
    // 大小写不敏感文件系统上 agents.md 与 AGENTS.md 的 realpath 相同。
    expect(await readInstructionFile(root)).toEqual({
      fileName: "AGENTS.md",
      content: "plural",
      ignored: [],
    });
  });

  it.skipIf(process.platform === "win32")("reports other non-empty candidates in load order", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "agents.md"), "plural-lower", "utf8");
    await fs.writeFile(path.join(root, "AGENTS.md"), "plural", "utf8");
    await fs.writeFile(path.join(root, "agent.md"), "singular-lower", "utf8");
    await fs.writeFile(path.join(root, "AGENT.md"), "canonical", "utf8");
    expect(await readInstructionFile(root)).toEqual({
      fileName: "AGENTS.md",
      content: "plural",
      ignored: ["agents.md", "AGENT.md", "agent.md"],
    });

    const [processor] = processorsOf(() => root);
    const parts = partsOf(await processor.process(makeMessage("hi"), makeContext()));
    const noteLines = parts.flatMap((part) => part.split("\n").filter((line) => line.startsWith("Note:")));
    expect(noteLines).toEqual([
      coexistenceNote("agents.md", "AGENTS.md"),
      coexistenceNote("AGENT.md", "AGENTS.md"),
      coexistenceNote("agent.md", "AGENTS.md"),
    ]);
  });

  it("does not report an empty other candidate as ignored", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "AGENTS.md"), "plural", "utf8");
    await fs.writeFile(path.join(root, "AGENT.md"), "   \n", "utf8");
    expect(await readInstructionFile(root)).toEqual({
      fileName: "AGENTS.md",
      content: "plural",
      ignored: [],
    });
  });

  it("does not report a same-name directory as ignored", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "AGENTS.md"), "plural", "utf8");
    await fs.mkdir(path.join(root, "AGENT.md"));
    expect(await readInstructionFile(root)).toEqual({
      fileName: "AGENTS.md",
      content: "plural",
      ignored: [],
    });
  });

  it("falls back past an empty candidate to the next non-empty file", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "AGENTS.md"), "", "utf8");
    await fs.writeFile(path.join(root, "AGENT.md"), "legacy", "utf8");
    expect(await readInstructionFile(root)).toEqual({
      fileName: "AGENT.md",
      content: "legacy",
      ignored: [],
    });
  });

  it("falls back past a directory candidate to the next non-empty file", async () => {
    const root = await tmpRoot();
    await fs.mkdir(path.join(root, "AGENTS.md"));
    await fs.writeFile(path.join(root, "AGENT.md"), "legacy", "utf8");
    expect(await readInstructionFile(root)).toEqual({
      fileName: "AGENT.md",
      content: "legacy",
      ignored: [],
    });
  });

  it("missing or empty files yield null", async () => {
    const root = await tmpRoot();
    expect(await readInstructionFile(root)).toBeNull();
    await fs.writeFile(path.join(root, "AGENT.md"), "   \n", "utf8");
    expect(await readInstructionFile(root)).toBeNull();
  });

  it("candidate order is plural-first", () => {
    expect([...INSTRUCTION_FILE_CANDIDATES]).toEqual(["AGENTS.md", "agents.md", "AGENT.md", "agent.md"]);
  });

  it("loads a lone lowercase plural agents.md (case-insensitive FS resolves it to the first candidate)", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "agents.md"), "lower plural", "utf8");
    // win32 大小写不敏感：AGENTS.md 候选 stat 命中同一文件，故报告名为候选名。
    const expectedName = process.platform === "win32" ? "AGENTS.md" : "agents.md";
    expect(await readInstructionFile(root)).toEqual({
      fileName: expectedName,
      content: "lower plural",
      ignored: [],
    });
    const [processor] = processorsOf(() => root);
    const parts = partsOf(await processor.process(makeMessage("hi"), makeContext()));
    expect(parts[2]).toContain(`Workspace instructions loaded from ${expectedName}`);
    expect(parts[2]).toContain("lower plural");
  });

  it("loads lowercase plural agents.md alongside a distinct legacy AGENT.md", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "agents.md"), "lower plural", "utf8");
    await fs.writeFile(path.join(root, "AGENT.md"), "legacy", "utf8");
    const expectedName = process.platform === "win32" ? "AGENTS.md" : "agents.md";
    expect(await readInstructionFile(root)).toEqual({
      fileName: expectedName,
      content: "lower plural",
      ignored: ["AGENT.md"],
    });
    const [processor] = processorsOf(() => root);
    const parts = partsOf(await processor.process(makeMessage("hi"), makeContext()));
    const noteLines = parts.flatMap((part) => part.split("\n").filter((line) => line.startsWith("Note:")));
    expect(noteLines).toEqual([coexistenceNote("AGENT.md", expectedName)]);
  });

  it("loads AGENTS.md alongside a distinct lowercase singular agent.md", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "AGENTS.md"), "plural", "utf8");
    await fs.writeFile(path.join(root, "agent.md"), "lower legacy", "utf8");
    // ignored 收录的是候选名：win32 上 AGENT.md 候选先于 agent.md 命中同一文件，
    // 故报告 AGENT.md（大小写不敏感文件系统上二者同文件）；POSIX 上即 agent.md。
    const expectedOther = process.platform === "win32" ? "AGENT.md" : "agent.md";
    expect(await readInstructionFile(root)).toEqual({
      fileName: "AGENTS.md",
      content: "plural",
      ignored: [expectedOther],
    });
    const [processor] = processorsOf(() => root);
    const parts = partsOf(await processor.process(makeMessage("hi"), makeContext()));
    expect(parts[2]).toContain("plural");
    expect(parts[2]).not.toContain("lower legacy");
    const noteLines = parts.flatMap((part) => part.split("\n").filter((line) => line.startsWith("Note:")));
    expect(noteLines).toEqual([coexistenceNote(expectedOther, "AGENTS.md")]);
  });
});

describe("environment envelope", () => {
  it("carries time with weekday and UTC offset, time zone, OS, and the shell invocation", () => {
    const envelope = buildEnvironmentEnvelope(
      new Date("2026-09-23T14:05:33+08:00"),
      "win32",
      { file: "C:\\Program Files\\Git\\bin\\bash.exe", args: ["--login", "-c"] },
    );
    expect(envelope.startsWith("<system-reminder>\nSession environment")).toBe(true);
    expect(envelope).toContain("2026-09-23 14:05:33 (Wednesday)");
    expect(envelope).toContain("UTC+08:00");
    expect(envelope).toContain("Operating system: Windows (win32)");
    expect(envelope).toContain('"C:\\Program Files\\Git\\bin\\bash.exe" --login -c <command>');
    expect(envelope).toContain("bash syntax (POSIX-compatible)");
    expect(envelope).toContain("Write shell commands for that shell only.");
    expect(envelope).toContain("Time zone: ");
    expect(envelope.endsWith("\n</system-reminder>")).toBe(true);
  });

  it("falls back to the platform-default line without a shell template", () => {
    const envelope = buildEnvironmentEnvelope(new Date("2026-09-23T14:05:33Z"), "linux", undefined);
    expect(envelope).toContain("Operating system: Linux (linux)");
    expect(envelope).toContain("platform default shell expansion");
  });

  it("maps platforms and shell executables to labels", () => {
    expect(osLabel("win32")).toBe("Windows");
    expect(osLabel("darwin")).toBe("macOS");
    expect(osLabel("linux")).toBe("Linux");
    expect(describeCommandShell({ file: "C:\\Windows\\system32\\cmd.exe", args: ["/d", "/s", "/c"] })).toContain("cmd.exe syntax");
    expect(describeCommandShell({ file: "powershell.exe", args: ["-NoProfile", "-Command"] })).toContain("PowerShell syntax");
    expect(describeCommandShell({ file: "wsl.exe", args: ["-e", "bash", "-lc"] })).toContain("WSL");
  });
});

describe("envelope and cap", () => {
  it("wraps content in the shared reminder envelope shape", () => {
    const envelope = buildInstructionEnvelope("AGENTS.md", "RULES");
    expect(envelope.startsWith("<system-reminder>\n")).toBe(true);
    expect(envelope.endsWith("\n</system-reminder>")).toBe(true);
    expect(envelope).toContain("Workspace instructions loaded from AGENTS.md");
    expect(envelope).toContain("RULES");
  });

  it("does not truncate content exactly at the byte budget", () => {
    const exact = "x".repeat(INSTRUCTION_MAX_BYTES);
    const capped = capInstructionContent(exact);
    expect(capped).toBe(exact);
    expect(capped).not.toContain("[Truncated");
  });

  it("truncates content one byte over the budget with a visible note", () => {
    const capped = capInstructionContent("x".repeat(INSTRUCTION_MAX_BYTES + 1));
    expect(capped).toContain("[Truncated:");
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(INSTRUCTION_MAX_BYTES + 200);
  });

  it("does not leave an isolated high surrogate at a multibyte cut", () => {
    // 四字节表情占两个 UTF-16 码元；现有 90% 循环会切在代理对中间。
    const content = "😀".repeat(INSTRUCTION_MAX_BYTES / 4 + 1);
    const capped = capInstructionContent(content);
    expect(capped).toContain("[Truncated:");
    const body = capped.split("\n\n[Truncated:")[0]!;
    expect(body).not.toMatch(/[\uD800-\uDBFF]$/);
  });

  it("truncates oversized content with a visible note", () => {
    const big = "x".repeat(120 * 1024);
    const capped = capInstructionContent(big, 100 * 1024);
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(100 * 1024 + 200);
    expect(capped).toContain("[Truncated:");
  });
});

describe("instructions processor", () => {
  it("registers one parent-only processor named instructions at order 800", () => {
    const processors = processorsOf(() => "");
    expect(processors).toHaveLength(1);
    expect(processors[0].name).toBe("instructions");
    expect(processors[0].order).toBe(800);
    expect(processors[0].inheritToSubagents).toBe(false);
  });

  it("injects the environment envelope FIRST, then the instruction file, on the first turn only", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "AGENT.md"), "build with npm test", "utf8");
    const [processor] = processorsOf(() => root, undefined, () => ({ file: "bash.exe", args: ["-c"] }));

    const first = await processor.process(makeMessage("你好"), makeContext());
    const parts = partsOf(first);
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe("你好");
    expect(parts[1]).toContain("Session environment");
    expect(parts[1]).toContain("Command shell (used by the Bash tool)");
    expect(parts[2]).toContain("build with npm test");
    expect(parts[2]).toContain("Workspace instructions loaded from AGENT.md");

    const second = await processor.process(makeMessage("继续"), makeContext());
    expect(partsOf(second)).toEqual(["继续"]);
  });

  it.each(["AGENT.md", "agent.md"])("still injects a lone legacy %s without a coexistence note", async (fileName) => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, fileName), "legacy rules", "utf8");
    const [processor] = processorsOf(() => root);

    const parts = partsOf(await processor.process(makeMessage("hi"), makeContext()));
    expect(parts[2]).toContain("legacy rules");
    expect(parts[2]).toMatch(/Workspace instructions loaded from (?:AGENT|agent)\.md/);
    expect(parts.flatMap((part) => part.split("\n").filter((line) => line.startsWith("Note:")))).toEqual([]);
  });

  it("adds a standalone coexistence note after the loaded plural envelope", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "AGENTS.md"), "plural rules", "utf8");
    await fs.writeFile(path.join(root, "AGENT.md"), "legacy rules", "utf8");
    const [processor] = processorsOf(() => root);

    const parts = partsOf(await processor.process(makeMessage("hi"), makeContext()));
    expect(parts[2]).toContain("Workspace instructions loaded from AGENTS.md");
    expect(parts[2]).toContain("plural rules");
    expect(parts[2]).not.toContain("legacy rules");
    expect(parts[2]).not.toContain("Note:");
    const noteLines = parts.flatMap((part) => part.split("\n").filter((line) => line.startsWith("Note:")));
    expect(noteLines).toEqual([coexistenceNote("AGENT.md", "AGENTS.md")]);
  });

  it("injects the environment envelope even without a workspace root or instruction file", async () => {
    const [noRoot] = processorsOf(() => undefined);
    const parts = partsOf(await noRoot.process(makeMessage("hi"), makeContext()));
    expect(parts).toHaveLength(2);
    expect(parts[0]).toBe("hi");
    expect(parts[1]).toContain("Session environment");
    expect(parts[1]).not.toContain("Workspace instructions loaded");
    expect(parts.join("\n")).not.toContain("Note:");

    const empty = await tmpRoot();
    const [noFile] = processorsOf(() => empty);
    const parts2 = partsOf(await noFile.process(makeMessage("hi"), makeContext()));
    expect(parts2).toHaveLength(2);
    expect(parts2[1]).toContain("Session environment");
    expect(parts2.join("\n")).not.toContain("Note:");
  });

  it("skips continuation sessions entirely (stored first turn already carries the envelopes)", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "AGENT.md"), "rules", "utf8");
    const [processor] = processorsOf(() => root, () => true);
    const message = await processor.process(makeMessage("继续"), makeContext());
    expect(partsOf(message)).toEqual(["继续"]);
  });

  it("continuation in a coexistence workspace injects neither envelope nor note", async () => {
    const root = await tmpRoot();
    await fs.writeFile(path.join(root, "AGENTS.md"), "plural", "utf8");
    await fs.writeFile(path.join(root, "AGENT.md"), "legacy", "utf8");
    const [processor] = processorsOf(() => root, () => true);
    const message = await processor.process(makeMessage("继续"), makeContext());
    expect(partsOf(message)).toEqual(["继续"]);
    expect(partsOf(message).join("\n")).not.toContain("Note:");
  });

  it("consumes the attempt even when skipped (a later file waits for the next session)", async () => {
    const root = await tmpRoot();
    const [processor] = processorsOf(() => root);
    await processor.process(makeMessage("first"), makeContext());
    await fs.writeFile(path.join(root, "AGENT.md"), "late rules", "utf8");
    const second = await processor.process(makeMessage("second"), makeContext());
    expect(partsOf(second)).toEqual(["second"]);
  });
});
