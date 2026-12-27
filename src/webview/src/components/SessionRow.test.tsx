// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../../../shared/ipc";
import { SessionRow } from "./SessionRow";

const NOW = new Date("2026-12-25T12:00:00Z").getTime();
const session: Session = {
  id: "s1",
  title: "修复消息重编辑回车重新发送的长标题场景",
  createdAt: NOW - 3_600_000,
  updatedAt: NOW - 300_000,
  messageCount: 2,
  workspaceRoot: "",
};
const t = (key: string) => key;

function renderRow(extra: Partial<Parameters<typeof SessionRow>[0]> = {}) {
  return render(
    <ul>
      <SessionRow
        t={t}
        session={session}
        active={false}
        running={false}
        onSelect={() => {}}
        onArchive={() => {}}
        archiveLabel="sidebar.archive"
        {...extra}
      />
    </ul>,
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("SessionRow", () => {
  it("空闲状态槽为空，不显示静态圆点", () => {
    const { container } = renderRow();
    expect(container.querySelector("li")?.getAttribute("data-slot-state")).toBe("empty");
    expect(container.querySelector(".lucide-loader-circle")).toBeNull();
    expect(container.querySelector(".lucide-pin")).toBeNull();
    expect(screen.getByTestId("session-row-slot").children).toHaveLength(0);
  });

  it("分叉会话在空闲槽显示来源标记，保留存储标题与相对时间", () => {
    const child = { ...session, forkedFrom: { sessionId: "parent" } };
    const { container } = renderRow({ session: child });
    expect(screen.getByTestId("session-row-slot").querySelector("svg")).toHaveAttribute("width", "14");
    expect(screen.getByRole("button", { name: session.title })).toHaveAttribute("aria-description", "chat.fork.childTime");
    expect(container.querySelector("time")).toHaveTextContent("time.minutes");
  });

  it.each(["running", "pinned", "unread"])("分叉标记让位于 %s", (state) => {
    renderRow({ session: { ...session, forkedFrom: { sessionId: "parent" } }, [state]: true });
    expect(screen.getByTestId("session-row-slot").children).toHaveLength(1);
    expect(screen.getByTestId("session-row-slot").querySelector("svg[width='14']")).toBeNull();
  });

  it("未读状态槽显示蓝色圆点", () => {
    const { container } = renderRow({ unread: true });
    expect(container.querySelector("li")?.getAttribute("data-slot-state")).toBe("unread");
    expect(screen.getByTestId("session-row-slot").querySelector(".bg-\\(--color-status-unread\\)")).toBeTruthy();
  });

  it("置顶状态槽显示 Pin 图标", () => {
    const { container } = renderRow({ pinned: true });
    expect(container.querySelector("li")?.getAttribute("data-slot-state")).toBe("pin");
    expect(container.querySelector(".lucide-pin")).toBeTruthy();
  });

  it("运行态优先于图钉和未读", () => {
    const { container } = renderRow({ pinned: true, unread: true, running: true });
    expect(container.querySelector("li")?.getAttribute("data-slot-state")).toBe("running");
    expect(container.querySelector(".animate-spin")).toBeTruthy();
    expect(container.querySelector(".lucide-pin")).toBeNull();
  });

  it("相对时间走新字典签名", () => {
    const { container } = renderRow();
    expect(container.querySelector("time")?.textContent).toBe("time.minutes");
  });

  it("有增删数时替换时间，悬停时两者让位操作钮", () => {
    const { container } = renderRow({ changes: { additions: 8, deletions: 2 } });
    expect(container.querySelector("time")).toBeNull();
    expect(screen.getByRole("img", { name: "changes.lines" })).toBeTruthy();
    expect(screen.getByText("+8")).toBeTruthy();
    expect(screen.getByText("−2")).toBeTruthy();
    expect(screen.getByTestId("session-row-meta").className).toContain("group-hover:hidden");
    expect(screen.getByTestId("session-row-actions").className).toContain("group-hover:flex");
  });

  it("超长标题保留完整 title，不再跑马灯", () => {
    const { container } = renderRow();
    expect(screen.getByTitle(session.title)).toBeTruthy();
    fireEvent.mouseEnter(container.querySelector("li")!);
    expect(container.querySelector(".marquee-title")).toBeNull();
    expect(screen.getByTestId("overflow-fade-text").textContent).toBe(session.title);
  });

  it("当前选中行使用不透明选中底色渐隐", () => {
    const { container } = renderRow({ active: true });
    const row = container.querySelector("li")!;
    expect(row.className).toContain("[--session-row-fade:var(--color-row-selected-solid)]");
    expect(row.className).toContain("bg-(--color-row-selected)");
    expect(row.style.getPropertyValue("--session-row-fade")).toBe("");
  });

  it("未选中行悬停时使用不透明悬停底色渐隐", () => {
    const { container } = renderRow();
    const row = container.querySelector("li")!;
    expect(row.className).toContain("[--session-row-fade:var(--color-sidebar)]");
    expect(row.className).toContain("hover:[--session-row-fade:var(--color-row-hover-solid)]");
    expect(row.className).not.toContain("--color-row-hover]");
    expect(row.style.getPropertyValue("--session-row-fade")).toBe("");
  });

  it("归档与分组动作仍触发原回调", () => {
    const onArchive = vi.fn();
    const onMoveToTop = vi.fn();
    const onRemoveFromGroup = vi.fn();
    renderRow({ onArchive, onMoveToTop, onRemoveFromGroup });
    fireEvent.click(screen.getByRole("button", { name: "sidebar.archive", hidden: true }));
    expect(onArchive).toHaveBeenCalledWith("s1");
    fireEvent.click(screen.getByRole("button", { name: "sidebar.group.moveToTop", hidden: true }));
    expect(onMoveToTop).toHaveBeenCalledWith("s1");
    fireEvent.click(screen.getByRole("button", { name: "sidebar.group.remove", hidden: true }));
    expect(onRemoveFromGroup).toHaveBeenCalledWith("s1");
  });
});
