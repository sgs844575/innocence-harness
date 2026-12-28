import { describe, expect, it } from "vitest";
import type { Session } from "../../../shared/ipc";
import { automationTargets } from "./automationTargets";

const chat = (id: string, workspaceRoot?: string): Session => ({
  id, title: "Check", createdAt: 1, updatedAt: 2, messageCount: 1, workspaceRoot,
});

describe("自动化会话目标", () => {
  it("仅延长冲突的编号，短编号等于另一个编号的后缀时仍能区分", () => {
    const list = automationTargets([chat("1234"), chat("c1234"), chat("a11234"), chat("b11234"), chat("x4567")], "Tasks");
    expect(list.map((target) => target.label)).toEqual([
      "Tasks · 1234 · Check", "Tasks · c1234 · Check", "Tasks · a11234 · Check", "Tasks · b11234 · Check", "Tasks · 4567 · Check",
    ]);
  });

  it("隐藏辅助会话和非法目标，长路径与完整编号保留在提示中", () => {
    const root = "D:/Projects/" + "a".repeat(180);
    const list = automationTargets([
      chat(" "), chat(" invalid "), { ...chat("main"), aux: true }, chat("x4567", root), chat("repeated"), chat("repeated"),
    ], "Tasks");
    expect(list).toHaveLength(1);
    expect(list[0]!.label.indexOf("4567")).toBeLessThan(20);
    expect(list[0]!.label).toContain("4567 · Check");
    expect(list[0]!.title).toContain(root);
    expect(list[0]!.title).toContain("x4567");
  });
});
