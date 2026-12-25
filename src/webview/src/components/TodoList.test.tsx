// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TodoList } from "./TodoList";
import type { TodoItem } from "./chat/toolRows";

afterEach(cleanup);

const todos: TodoItem[] = [
  { content: "读取会话索引", status: "completed" },
  { content: "运行回归测试", status: "in_progress" },
  { content: "提交并验证结果", status: "pending" },
];

describe("TodoList", () => {
  it("renders completed, in-progress, and pending states from the same list", () => {
    const { container } = render(<TodoList todos={todos} />);
    const items = screen.getAllByRole("listitem");
    expect(items.map((item) => (item as HTMLElement).dataset.status)).toEqual([
      "completed",
      "in_progress",
      "pending",
    ]);
    expect(items[0]!.querySelector("span")!.className).toContain("line-through");
    expect(items[1]!.querySelector(".animate-spin")).toBeTruthy();
    expect(items[2]!.querySelector("svg")).toBeTruthy();
    expect(container.querySelectorAll("li")).toHaveLength(3);
  });

  it("keeps the full todo text in the title while the row stays single-line", () => {
    const content = "一项很长的待办内容".repeat(20);
    render(<TodoList todos={[{ content, status: "pending" }]} />);
    expect(screen.getByTitle(content)).toBeTruthy();
    expect(screen.getByText(content).className).toContain("truncate");
  });

  it("renders an empty list without placeholder rows", () => {
    const { container } = render(<TodoList todos={[]} />);
    expect(screen.getByRole("list")).toBeTruthy();
    expect(container.querySelectorAll("li")).toHaveLength(0);
  });
});
