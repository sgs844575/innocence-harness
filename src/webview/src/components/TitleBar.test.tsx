// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TitleBar } from "./TitleBar";
import { TitleBarCommitButton } from "./TitleBarCommitButton";

const originalInnerWidth = window.innerWidth;
const t = (key: string) => key;

afterEach(() => {
  cleanup();
  delete (window as unknown as { innocencecode?: unknown }).innocencecode;
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: originalInnerWidth });
});

function setViewportWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  fireEvent(window, new Event("resize"));
}

function titleBarProps(extra: Partial<Parameters<typeof TitleBar>[0]> = {}): Parameters<typeof TitleBar>[0] {
  return {
    t,
    platform: "win32",
    sidebarOpen: true,
    onToggleSidebar: () => {},
    landing: false,
    title: "修复登录状态同步",
    ...extra,
  };
}

function commitButton(extra: Partial<Parameters<typeof TitleBarCommitButton>[0]> = {}) {
  return (
    <TitleBarCommitButton
      t={t}
      root="D:/repo"
      branch="main"
      onSwitched={() => {}}
      onCommitted={() => {}}
      onError={() => {}}
      {...extra}
    />
  );
}

describe("TitleBar", () => {
  it("无会话时仍保留收起侧栏后的待处理入口", () => {
    render(<TitleBar {...titleBarProps({ sidebarOpen: false, landing: true, pendingEntry: <button type="button">Needs you</button> })} />);
    expect(screen.getByRole("button", { name: "Needs you" })).toBeVisible();
  });

  it("待处理入口占用窄窗顶栏时，提交保留名称与图标，原编辑器在已有菜单中可用", () => {
    setViewportWidth(390);
    const props = titleBarProps({
      sidebarOpen: false, project: "Workspace", commitSlot: commitButton(),
      menuItems: [{ id: "pin", label: "Pin" }],
      externalEditor: <button type="button">Open editor</button>,
      pendingEntry: <button type="button">Needs you</button>,
    });
    const view = render(<TitleBar {...props} />);
    const trigger = screen.getByRole("button", { name: "commit.commit" });
    expect(trigger.querySelector("svg")).not.toBeNull();
    expect(trigger).toHaveAttribute("title", "commit.commit");
    fireEvent.click(screen.getByTitle("titlebar.menu.open"));
    expect(screen.getByRole("menu")).toContainElement(screen.getByRole("button", { name: "Open editor" }));
    setViewportWidth(480);
    expect(screen.getByRole("menu")).not.toContainElement(screen.getByRole("button", { name: "Open editor" }));
    setViewportWidth(390);
    view.rerender(<TitleBar {...props} pendingEntry={null} />);
    expect(screen.getByRole("menu")).not.toContainElement(screen.getByRole("button", { name: "Open editor" }));
  });

  it("不再渲染前进/后退存根", () => {
    render(<TitleBar {...titleBarProps()} />);
    expect(screen.queryByRole("button", { name: "titlebar.back" })).toBeNull();
    expect(screen.queryByRole("button", { name: "titlebar.forward" })).toBeNull();
  });

  it("超长会话标题单行截断并保留完整 title，不再限制 40% 宽", () => {
    const title = "修复登录状态同步并补齐并发边界与回归测试的超长会话标题";
    render(<TitleBar {...titleBarProps({ title })} />);
    const label = screen.getByTitle(title);
    expect(label.textContent).toBe(title);
    expect(label.className).toContain("truncate");
    expect(label.className).not.toContain("max-w-[40%]");
  });

  it.each<["static" | "slot", string]>([
    ["static", "feature/ui-refresh"],
    ["slot", "branch-slot"],
  ])("分支胶囊在 ≤900px 隐藏（%s）", (kind, label) => {
    render(
      <TitleBar
        {...titleBarProps({
          branch: kind === "static" ? label : null,
          branchSlot: kind === "slot" ? <button type="button">{label}</button> : undefined,
        })}
      />,
    );
    const branchNode = kind === "static" ? screen.getByTitle(label) : screen.getByRole("button", { name: label });
    expect(branchNode.parentElement?.className).toContain("[@media(max-width:900px)]:hidden");
  });

  it("项目胶囊可收缩并截断文字，图标保持固定尺寸", () => {
    const project = "D:/repo";
    render(<TitleBar {...titleBarProps({ project })} />);
    const pillNode = screen.getByTitle(`titlebar.project ${project}`);
    expect(pillNode.className).toContain("min-w-0");
    expect(pillNode.className).not.toContain("shrink-0");
    const label = screen.getByText(project);
    expect(label.className).toContain("min-w-0");
    expect(label.className).toContain("max-w-[180px]");
    expect(label.className).toContain("truncate");
    expect(pillNode.querySelector("svg")?.getAttribute("class")).toContain("shrink-0");
  });

  it("侧栏展开时左段在 ≤760px 收窄为开关宽并恢复主区底色", () => {
    const props = titleBarProps();
    const { rerender } = render(<TitleBar {...props} />);
    const segment = screen.getByRole("banner").firstElementChild as HTMLElement;
    expect(segment.className).toContain("w-(--layout-sidebar-width)");
    expect(segment.className).toContain("[@media(max-width:760px)]:w-(--layout-titlebar-hit)");
    expect(segment.className).toContain("[@media(max-width:760px)]:bg-(--color-background)");
    rerender(<TitleBar {...props} sidebarOpen={false} />);
    expect(segment.className).toContain("w-(--layout-titlebar-hit)");
    expect(segment.className).toContain("bg-(--color-background)");
    expect(segment.className).not.toContain("[@media(max-width:760px)]:");
  });

  it("标题栏右段与主区共用框令牌，折叠后全部去掉", () => {
    const props = titleBarProps();
    const { rerender } = render(<TitleBar {...props} />);
    const segment = screen.getByRole("banner").lastElementChild as HTMLElement;
    expect(segment.className).toContain("rounded-tl-(--radius-shell)");
    expect(segment.className).toContain("border-l-[length:var(--layout-frame-border-width)]");
    expect(segment.className).toContain("border-t-[length:var(--layout-frame-border-width)]");
    expect(segment.className).toContain("border-r-[length:var(--layout-frame-border-width)]");
    expect(segment.className).toContain("shadow-(--shadow-frame)");
    expect(segment.className).toContain("[@media(max-width:760px)]:rounded-none");
    expect(segment.className).toContain("[@media(max-width:760px)]:border-0");
    expect(segment.className).toContain("[@media(max-width:760px)]:shadow-none");
    rerender(<TitleBar {...props} sidebarOpen={false} />);
    expect(segment.className).toContain("border-0");
    expect(segment.className).toContain("shadow-none");
    expect(segment.className).toContain("rounded-none");
    expect(segment.className).not.toContain("[@media(max-width:760px)]:");
  });

  it("只在会话页渲染 App 注入的提交槽位", () => {
    const { rerender } = render(<TitleBar {...titleBarProps({ commitSlot: <button type="button">commit-slot</button> })} />);
    expect(screen.getByRole("button", { name: "commit-slot" })).toBeTruthy();
    rerender(<TitleBar {...titleBarProps({ landing: true, commitSlot: <button type="button">commit-slot</button> })} />);
    expect(screen.queryByRole("button", { name: "commit-slot" })).toBeNull();
  });

  it.each<[string, boolean, string]>([
    ["", false, "titlebar.appMenu.noWorkspace"],
    ["D:/repo", true, "dock.review.notRepo"],
  ])("提交按钮在 root=%s disabled=%s 时禁用并说明原因", (root, disabled, reason) => {
    render(<TitleBar {...titleBarProps({ commitSlot: commitButton({ root, disabled }) })} />);
    const button = screen.getByRole("button", { name: "commit.commit" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-description", reason);
  });

  it("可提交时打开弹层并同步 aria-expanded/aria-controls", async () => {
    render(<TitleBar {...titleBarProps({ commitSlot: commitButton() })} />);
    const button = screen.getByRole("button", { name: "commit.commit" });
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog", { name: "capsule.commitPush" });
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(button).toHaveAttribute("aria-controls", dialog.id);
  });

  it("视口低于 1100px 隐藏终端与面板内联工具，恢复后重新显示", () => {
    setViewportWidth(1080);
    render(<TitleBar {...titleBarProps({ onToggleTerminal: () => {}, onToggleDock: () => {} })} />);
    expect(screen.queryByRole("button", { name: "titlebar.terminal" })).toBeNull();
    expect(screen.queryByRole("button", { name: "titlebar.dock" })).toBeNull();
    setViewportWidth(1100);
    expect(screen.getByRole("button", { name: "titlebar.terminal" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "titlebar.dock" })).toBeTruthy();
  });
});
