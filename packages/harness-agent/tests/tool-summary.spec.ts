import { describe, expect, it } from "vitest";
import { summarizeToolTitle } from "../src/tool-summary";

describe("summarizeToolTitle", () => {
  it("文件工具取路径基名（反斜杠归一）", () => {
    expect(summarizeToolTitle("Read", { file_path: "D:\\repo\\src\\a.ts" })).toBe("a.ts");
    expect(summarizeToolTitle("Edit", { path: "src/b/c.ts" })).toBe("c.ts");
  });

  it.each(["Read", "Write", "Edit"])("%s 使用权限判定的路径，旧字段只作兼容", (name) => {
    expect(summarizeToolTitle(name, { path: "checked.md", file_path: "unrelated.md" })).toBe("checked.md");
  });

  it("搜索工具取 pattern/query（多行取首行）", () => {
    expect(summarizeToolTitle("Grep", { pattern: "reduceSubagentRuns" })).toBe("reduceSubagentRuns");
    expect(summarizeToolTitle("Glob", { pattern: "**/*.spec.ts" })).toBe("**/*.spec.ts");
    expect(summarizeToolTitle("Search", { query: "首行\n次行" })).toBe("首行");
  });

  it("终端工具取命令首行并截断超长值", () => {
    expect(summarizeToolTitle("Bash", { command: "npm test -- --run\nsecond line" })).toBe("npm test -- --run");
    const long = "x".repeat(200);
    expect(summarizeToolTitle("Bash", { command: long })).toBe(`${"x".repeat(120)}…`);
  });

  it("抓取类工具取 url；todo 工具取进行中事项", () => {
    expect(summarizeToolTitle("Fetch", { url: "https://example.test/a?b=1" })).toBe("https://example.test/a?b=1");
    expect(
      summarizeToolTitle("TodoWrite", {
        todos: [
          { content: "第一项", status: "completed" },
          { content: "第二项", status: "in_progress" },
        ],
      }),
    ).toBe("第二项");
  });

  it("task/agent 类工具取 description；其余无匹配返回 undefined", () => {
    expect(summarizeToolTitle("Task", { description: "定位渲染" })).toBe("定位渲染");
    expect(summarizeToolTitle("Something", { description: "不该命中" })).toBeUndefined();
    expect(summarizeToolTitle("Read", {})).toBeUndefined();
    expect(summarizeToolTitle("Read", undefined)).toBeUndefined();
  });
});
