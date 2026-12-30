// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createT } from "../../lib/i18n";
import { ToolTimeline } from "./ToolRow";
import type { ToolRowModel } from "./toolRows";

afterEach(cleanup);
const en = createT("en-US"), zh = createT("zh-CN");
const options = { explore: true, changes: true, terminal: true, repeated: true };
const get = (name: string) => screen.getByTestId("tool-" + name);
const toggles = () => screen.getAllByTestId("tool-row-toggle");
const group = () => get("group-toggle");
const click = (node: HTMLElement) => { node.focus(); fireEvent.click(node); };
const escape = (node: HTMLElement) => fireEvent.keyDown(node, { key: "Escape" });
const make = (key: string, patch: Partial<ToolRowModel> = {}): ToolRowModel => ({
  id: "same", toolName: "Bash", verbKey: "tool.verb.bash", title: "run tests", command: "run tests",
  rowKey: key, invocationId: key, resultText: "output " + key, running: false, isError: false, ...patch,
});
const failed = make("first", { isError: true, resultText: "first error\nline 2" });
const stopped = make("second", { isError: true, cancelled: true, resultText: "stopped by user" });
const running = make("third", { running: true, resultText: undefined });
const other = make("fourth", { isError: true, resultText: "other error" });

describe("连续操作的收起状态和回执定位", () => {
  it.each(["zh-CN", "en-US"] as const)("%s 只有一个标题按钮，失败和取消不重复计数，运行提示不是动作", locale => {
    const cn = locale === "zh-CN";
    const { container } = render(<ToolTimeline rows={[failed, stopped, running, other]} grouping={options}
      t={cn ? zh : en} />);
    expect(group()).toHaveAccessibleName(cn ? "终端命令，共 4 次操作" : "Commands, 4 operations");
    const target = document.getElementById(group().getAttribute("aria-controls")!);
    expect(target).toHaveAttribute("inert");
    expect(target).toHaveAttribute("aria-hidden", "true");
    expect(group()).toHaveAttribute("aria-expanded", "false");
    expect(get("group-failed")).toHaveTextContent(cn ? "2 失败" : "2 failed");
    expect(get("group-cancelled")).toHaveTextContent(cn ? "1 已取消" : "1 canceled");
    expect(get("group-running")).toHaveTextContent(cn ? "1 进行中" : "1 active");
    expect(get("group-running").closest("button")).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(3);
    expect(container.querySelector("button button")).toBeNull();
    expect(screen.queryByText("other error")).toBeNull();
  });

  it("首个失败和明确取消各定位自己的回执，Esc 先关回执再退组，保留焦点", () => {
    render(<ToolTimeline rows={[failed, stopped, running, other]} grouping={options} t={en} />);
    click(get("group-failed"));
    const target = get("row-result");
    expect(group()).toHaveAttribute("aria-expanded", "true");
    expect(target).toHaveFocus();
    expect(target).toHaveTextContent("first error line 2");
    expect(target.closest("[data-row-key]")).toHaveAttribute("data-row-key", "first");
    expect(toggles().map(btn => btn.getAttribute("aria-expanded"))).toEqual(["true", "false", "false", "false"]);
    expect(screen.queryByText("other error")).toBeNull();
    fireEvent.keyDown(target, { key: "Escape", isComposing: true });
    fireEvent.keyDown(target, { key: "Escape", repeat: true });
    fireEvent.keyDown(target, { key: "Escape", keyCode: 229 });
    expect(target).toHaveFocus();
    expect(escape(target)).toBe(false);
    expect(group()).toHaveAttribute("aria-expanded", "true");
    expect(toggles()[0]).toHaveFocus();
    expect(escape(toggles()[0]!)).toBe(false);
    expect(group()).toHaveFocus();
    expect(group()).toHaveAttribute("aria-expanded", "false");
    click(get("group-cancelled"));
    const cancelled = get("row-result");
    expect(cancelled).toHaveFocus();
    expect(cancelled.closest("[data-row-key]")).toHaveAttribute("data-row-key", "second");
    expect(cancelled).toHaveTextContent("stopped by user");
    expect(cancelled).not.toHaveTextContent("first error");
    click(get("group-back"));
    expect(group()).toHaveFocus();
    expect(group()).toHaveAttribute("aria-expanded", "false");
    expect(get("group-children")).toHaveAttribute("inert");
    expect(screen.queryByTestId("tool-row")).toBeNull();
  });

  it("等待只说明仍在等回执，手动展开后流中追加和后发先至不折叠、不抢焦点", () => {
    const show = (rows: ToolRowModel[]) => <ToolTimeline rows={rows} grouping={options} t={zh} />;
    const view = render(show([running]));
    click(get("row-toggle"));
    expect(get("row-result")).toHaveTextContent("等待回执");
    view.rerender(show([running, make("later", { running: true, resultText: undefined })]));
    expect(group()).toHaveAttribute("aria-expanded", "true");
    expect(toggles()[0]).toHaveAttribute("aria-expanded", "true");
    expect(toggles()[0]).toHaveFocus();
    toggles()[1]!.focus();
    view.rerender(show([running, make("later"), failed]));
    expect(group()).toHaveAttribute("aria-expanded", "true");
    expect(toggles()[1]).toHaveFocus();
    view.rerender(show([make("third"), make("later"), failed]));
    expect(get("row-result")).toHaveTextContent("output third");
    expect(toggles()[1]).toHaveFocus();
    expect(screen.queryByTestId("tool-group-running")).toBeNull();
    expect(screen.getAllByTestId("tool-row").map(node => node.dataset.rowKey)).toEqual(["third", "later", "first"]);
    click(group());
    view.rerender(show([make("third"), make("later"), failed, stopped]));
    expect(group()).toHaveAttribute("aria-expanded", "false");
    click(group());
    expect(get("row-result")).toHaveTextContent("output third");
  });

  it("正在聚焦的收起行随新增调用并组时焦点落在对应组头，不抢走另一处焦点", () => {
    const show = (rows: ToolRowModel[]) => <><button>Outside</button><ToolTimeline rows={rows} grouping={options} t={en} /></>;
    const view = render(show([running]));
    get("row-toggle").focus();
    view.rerender(show([running, other]));
    expect(group()).toHaveFocus();
    expect(group()).toHaveAttribute("aria-expanded", "false");
    view.rerender(show([running]));
    get("row-toggle").focus();
    const outside = screen.getByText("Outside");
    outside.focus();
    view.rerender(show([running, other]));
    expect(outside).toHaveFocus();
  });

  it("单行展开后并组，关闭该回执不连带关闭整个组", () => {
    const show = (rows: ToolRowModel[]) => <ToolTimeline rows={rows} grouping={options} t={en} />;
    const view = render(show([running]));
    click(get("row-toggle"));
    view.rerender(show([running, other]));
    const first = toggles()[0]!;
    expect(escape(first)).toBe(false);
    expect(group()).toHaveAttribute("aria-expanded", "true");
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-expanded", "false");
    expect(escape(first)).toBe(false);
    expect(group()).toHaveAttribute("aria-expanded", "false");
  });

  it("缺失唯一编号的旧记录隔着待办形成两组，组头和结果各自开合", () => {
    const old = (title: string) => make("legacy", { title, rowKey: undefined, invocationId: undefined });
    const todo = make("todo", { toolName: "TodoWrite", verbKey: "tool.verb.todo", command: undefined });
    render(<ToolTimeline rows={[old("one"), old("two"), todo, old("three"), old("four")]}
      grouping={options} t={en} />);
    const [first, second] = screen.getAllByTestId("tool-group-toggle");
    click(second!);
    expect(second).toHaveAttribute("aria-expanded", "true");
    expect(first).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("one")).toBeNull();
    expect(screen.getByText("three")).toBeVisible();
  });

  it("长按触发键不会重复切换，普通按键保持原生激活行为", () => {
    render(<ToolTimeline rows={[failed, other]} grouping={options} t={en} />);
    click(group());
    for (const node of [group(), get("group-failed"), toggles()[0]!]) {
      for (const key of ["Enter", " "]) {
        expect(fireEvent.keyDown(node, { key, repeat: true })).toBe(false);
        expect(fireEvent.keyDown(node, { key })).toBe(true);
      }
    }
  });

  it("独立轨迹即使复用同一调用编号也不互相展开", () => {
    const rows = [failed, stopped];
    render(<><ToolTimeline rows={rows} grouping={options} t={en} /><ToolTimeline rows={rows} grouping={options} t={en} /></>);
    const groups = screen.getAllByTestId("tool-group");
    const first = within(groups[0]!), last = within(groups[1]!);
    expect(first.getByTestId("tool-group-toggle").getAttribute("aria-controls"))
      .not.toEqual(last.getByTestId("tool-group-toggle").getAttribute("aria-controls"));
    click(last.getByTestId("tool-group-failed"));
    expect(first.queryByTestId("tool-row")).toBeNull();
    expect(last.getByTestId("tool-row-result")).toHaveFocus();
  });

  it("120 条操作收起时没有挂载子树，展开仍按原顺序，关闭立即卸下全部输出", () => {
    const { container } = render(<ToolTimeline grouping={options} t={en}
      rows={Array.from({ length: 120 }, (_, i) => make(String(i)))} />);
    expect(group()).toHaveTextContent("120");
    expect(screen.queryByTestId("tool-row")).toBeNull();
    expect(container.querySelector("pre")).toBeNull();
    click(group());
    expect(toggles()).toHaveLength(120);
    expect(container.querySelector("pre")).toBeNull();
    click(toggles()[119]!);
    expect(get("row-result")).toHaveTextContent("output 119");
    click(get("group-back"));
    expect(group()).toHaveFocus();
    expect(container.querySelector("pre")).toBeNull();
    expect(screen.queryByTestId("tool-row")).toBeNull();
  });
});

describe("文件与审批入口", () => {
  const edit = (key: string, patch: Partial<ToolRowModel> = {}): ToolRowModel => make(key, {
    toolName: "Edit", verbKey: "tool.verb.edit", command: undefined,
    title: key + ".ts", detail: "src", filePath: "src/" + key + ".ts",
    additions: 3, deletions: 1, diff: { added: "new " + key, removed: "old " + key }, ...patch,
  });
  it("预审与已决回执直达对应原行，点击路径独立打开，未触发写入动作", () => {
    const onOpenFile = vi.fn();
    const checked = edit("target", { precheck: { decision: "ask", fallback: "timeout" },
      permissionSource: "allowOnce", permissionTarget: "src/target.ts" });
    render(<ToolTimeline rows={[edit("first"), checked]} grouping={options} t={zh} onOpenFile={onOpenFile} />);
    expect(group()).toHaveTextContent("文件更改");
    expect(group()).toHaveTextContent("+6");
    expect(group()).toHaveTextContent("−2");
    expect(get("group-approval")).toHaveTextContent("审批记录");
    click(get("group-approval"));
    const target = get("row-approval");
    expect(target).toHaveFocus();
    expect(target).toContainElement(screen.getByTestId("permission-receipt"));
    expect(target).toContainElement(screen.getByTestId("permission-precheck"));
    expect(target.querySelector("button")).toBeNull();
    expect(screen.getByText("new target")).toBeVisible();
    expect(onOpenFile).not.toHaveBeenCalled();
    click(screen.getByTitle("src/target.ts"));
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(checked);
    expect(toggles()[1]).toHaveAttribute("aria-expanded", "true");
    expect(escape(target)).toBe(false);
    expect(toggles()[1]).toHaveFocus();
    expect(target).toBeVisible();
  });

  it("只提供真实权限来源或只提供预审时仍可直达，不伪造另一种决定", () => {
    render(<ToolTimeline rows={[edit("a", { permissionSource: "projectAllow" }),
      edit("b", { precheck: { decision: "allow", reason: "bounded change" } })]} grouping={options} t={en} />);
    click(get("group-approval"));
    const [a, b] = screen.getAllByTestId("tool-row-approval");
    expect(a).toHaveFocus();
    expect(a).toContainElement(screen.getByTestId("permission-receipt"));
    expect(b).toContainElement(screen.getByTestId("permission-precheck"));
    expect(b).toHaveTextContent("bounded change");
    expect(screen.queryByTestId("permission-precheck-human-decision")).toBeNull();
  });

  it("原预览与文件按钮独立，连续图像读取只挂载明确定位的缩略图", () => {
    const read = (key: string): ToolRowModel => make(key, { command: undefined, title: key + ".png",
      toolName: "Read", verbKey: "tool.verb.read", filePath: key + ".png",
      previewRef: { key: "sha256:" + "a".repeat(64), byteLength: 12, mediaType: "image/png" } });
    const onOpenFile = vi.fn();
    render(<ToolTimeline rows={[read("one"), read("two")]} grouping={options} t={en} onOpenFile={onOpenFile} />);
    expect(document.querySelector("img")).toBeNull();
    click(get("group-preview"));
    expect(get("row-result")).toHaveFocus();
    expect(screen.getByAltText("one.png")).toBeTruthy();
    expect(screen.queryByAltText("two.png")).toBeNull();
    expect(onOpenFile).not.toHaveBeenCalled();
    click(screen.getByTitle("two.png"));
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(read("two"));
  });
});
