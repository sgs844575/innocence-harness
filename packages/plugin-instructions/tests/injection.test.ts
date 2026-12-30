import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { processMessage, textMessage, type MessageProcessor, type MessageProcessorContext } from "@innocenceharness/harness-session";
import create, { createInstructionsPlugin, inspectInstructions, type InstructionsPluginOptions } from "../src";
import { put, tree } from "./layer-fixture";

function mount(root: string, options: Partial<InstructionsPluginOptions> = {}) {
  const parts: MessageProcessor[] = [];
  const processor = create({ getWorkspaceRoot: () => root, ...options });
  processor.apply({ session: { registerProcessor: (item: MessageProcessor) => parts.push(item) } } as never);
  return parts[0];
}

function context(patch: Partial<MessageProcessorContext> = {}): MessageProcessorContext {
  return {
    signal: new AbortController().signal, provider: { id: "test", async *chat() {} },
    scope: { sessionId: "session" }, ...patch,
  };
}

describe("指令原件入账", () => {
  it("临时会话的实际输入与起点限定预览一致", async () => {
    const { start, repo } = await tree();
    await fs.mkdir(path.join(repo, ".git"));
    await put(repo, "outside");
    await put(start, "private scope");
    const processor = mount(start, { startOnly: true });
    const message = await processor.process(textMessage("user", "new"), context());
    expect(message.parts[2]).toMatchObject({ text: expect.stringContaining("private scope") });
    expect(JSON.stringify(message)).not.toContain("outside");
  });
  it("只登记合并的原件，环境和独立同层说明不替代它，成功后才通知一次", async () => {
    const { start, parent } = await tree();
    await fs.mkdir(path.join(parent, ".git"));
    await put(start, "nearest");
    await put(start, "ignored text", "AGENT.md");
    await put(parent, "ancestor");
    const snapshot = await inspectInstructions(start);
    const receive = vi.fn();
    const register = vi.fn<NonNullable<MessageProcessorContext["onInputAppended"]>>();
    expect(create).toBe(createInstructionsPlugin);
    const processor = mount(start, { onInstructionsAppended: receive });
    const ctx = context({ onInputAppended: register });
    const first = await processMessage(textMessage("user", "request"), [processor], ctx);
    expect(first.parts).toHaveLength(4);
    expect(first.parts[1]).toMatchObject({ text: expect.stringContaining("Session environment") });
    expect(first.parts[2]).toMatchObject({ text: snapshot.envelope });
    expect(first.parts[3]).toMatchObject({ text: expect.stringContaining("AGENT.md also exists") });
    expect(JSON.stringify(first)).not.toContain("ignored text");
    expect(register).toHaveBeenCalledOnce();
    const [part, ack] = register.mock.calls[0];
    expect(part).toBe(first.parts[2]);
    expect(receive).not.toHaveBeenCalled();
    ack();
    ack();
    expect(receive).toHaveBeenCalledOnce();
    expect(receive.mock.calls[0][0]).toBe(part);
    expect(receive.mock.calls[0][1]).toEqual(snapshot.report);
    const second = await processMessage(textMessage("user", "another"), [processor], ctx);
    expect(second.parts).toHaveLength(1);
    expect(register).toHaveBeenCalledOnce();
  });

  it("无载入时只登记环境，观察失败与无登记端口均不影响用户输入", async () => {
    const { start } = await tree();
    const receive = vi.fn(() => { throw new Error("observer failed"); });
    const register = vi.fn<NonNullable<MessageProcessorContext["onInputAppended"]>>();
    const processor = mount(start, { onInstructionsAppended: receive });
    const first = await processor.process(textMessage("user", "request"), context({ onInputAppended: register }));
    expect(first.parts).toHaveLength(2);
    expect(register.mock.calls[0][0]).toBe(first.parts[1]);
    expect(receive).not.toHaveBeenCalled();
    expect(() => register.mock.calls[0][1]()).not.toThrow();
    expect(receive).toHaveBeenCalledWith(first.parts[1], expect.objectContaining({ root: start, used: 0 }));
    await mount(start, { onInstructionsAppended: receive }).process(textMessage("user", "test"), context());
    expect(receive).toHaveBeenCalledOnce();
  });

  it("真正入账前移除、复制或改写不确认，未注册回执时不假设已提交", async () => {
    const { start } = await tree();
    await put(start, "original");
    for (const kind of ["drop", "copy", "change"]) {
      const receive = vi.fn();
      const register = vi.fn<NonNullable<MessageProcessorContext["onInputAppended"]>>();
      const processor = mount(start, { onInstructionsAppended: receive });
      const processed = await processor.process(textMessage("user", "request"), context({ onInputAppended: register }));
      const [part, ack] = register.mock.calls[0];
      const expected = part.text;
      if (kind === "drop") processed.parts.pop();
      else if (kind === "copy") processed.parts[2] = { ...part };
      else part.text = "rewritten";
      // 与循环的原件登记端口一致，仅已保留且原文未改的片段可发送回执。
      if (processed.parts.includes(part) && part.text === expected) ack();
      if (kind === "change") ack();
      expect(receive).not.toHaveBeenCalled();
    }
  });

  it("只在主会话第一条实际用户输入执行，宿主显式判定优先于种子历史", async () => {
    const { start } = await tree();
    await put(start, "rules");
    const original = textMessage("user", "seed");
    const history = () => [original];
    const fallback = await mount(start).process(textMessage("user", "continue"), context({ history }));
    expect(fallback.parts).toHaveLength(1);
    const processor = mount(start, { isContinuationSession: () => false });
    const child = await processor.process(textMessage("user", "child"), context({ childId: "other" }));
    expect(child.parts).toHaveLength(1);
    const assistant = await processor.process(textMessage("assistant", "reply"), context());
    expect(assistant.parts).toHaveLength(1);
    const first = await processor.process(textMessage("user", "first real input"), context({ history }));
    expect(first.parts).toHaveLength(3);
    const continuing = await mount(start, { isContinuationSession: () => true })
      .process(textMessage("user", "continue"), context({ history: () => [] }));
    expect(continuing.parts).toHaveLength(1);
  });
});
