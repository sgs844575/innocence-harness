// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contentUrl } from "../composer/AttachmentChips";
import { ToolRow, ToolTimeline } from "./ToolRow";
import type { ToolRowModel } from "./toolRows";

afterEach(cleanup);

const t = (key: string) => key;

const editRow: ToolRowModel = {
  id: "c1",
  toolName: "Edit",
  verbKey: "tool.verb.edit",
  title: "app.css",
  detail: "src/styles",
  additions: 2,
  deletions: 1,
  running: false,
  isError: false,
  resultText: "done",
  diff: { removed: "old line", added: "new line\nnewer line" },
};

const imageRow: ToolRowModel = {
  id: "image",
  toolName: "Read",
  verbKey: "tool.verb.read",
  title: "icon.png",
  detail: "assets",
  filePath: "assets/icon.png",
  running: false,
  isError: false,
  resultText: "Read image/png at 512x512 pixels.",
  previewRef: { key: `sha256:${"a".repeat(64)}`, mediaType: "image/png", byteLength: 321 },
};

describe("ToolRow", () => {
  it("完成态：动词 + 文件名 + ±计数，chevron 悬停显现", () => {
    const { container } = render(<ToolRow t={t} row={editRow} />);
    expect(screen.getByText("tool.verb.edit")).toBeTruthy();
    expect(screen.getByText("app.css")).toBeTruthy();
    expect(screen.getByText("+2")).toBeTruthy();
    expect(screen.getByText("−1")).toBeTruthy();
    expect(container.querySelector(".group\\/tool-summary")).toBeTruthy();
  });

  it("展开渲染红绿 diff 行", () => {
    const { container } = render(<ToolRow t={t} row={editRow} />);
    expect(container.querySelector(".acc-panel")?.getAttribute("data-open")).toBe("false");
    // 主按钮（动词区）点击同样切换下拉。
    fireEvent.click(screen.getAllByRole("button")[0]!);
    expect(container.querySelector(".acc-panel")?.getAttribute("data-open")).toBe("true");
    expect(screen.getByText("old line")).toBeTruthy();
    expect(screen.getByText("newer line")).toBeTruthy();
    expect(container.querySelector(".diff-line-del")).toBeTruthy();
    expect(container.querySelector(".diff-line-add")).toBeTruthy();
    // diff 块限高自滚动（长写入不撑爆时间线）。
    expect(screen.getByText("old line").closest(".overflow-auto")?.className).toContain("max-h-60");
    // 不显示参数块
    expect(screen.queryByText("tool.params")).toBeNull();
  });

  it("运行中动词为渐变文字", () => {
    const { container } = render(<ToolRow t={t} row={{ ...editRow, running: true, diff: undefined, resultText: undefined }} />);
    expect(container.querySelector(".animated-gradient-text")).toBeTruthy();
  });

  it("失败态显示虚线下划线的状态文案", () => {
    render(<ToolRow t={t} row={{ ...editRow, isError: true, diff: undefined, resultText: "boom" }} />);
    const status = screen.getByText("tool.status.failed");
    expect(status.className).toContain("decoration-dotted");
  });

  it("失败的编辑行展开后在 diff 之上显示具体错误信息", () => {
    render(<ToolRow t={t} row={{ ...editRow, isError: true, resultText: "old_string 在文件中不存在" }} />);
    fireEvent.click(screen.getByTitle("tool.preview"));
    // 错误块与 diff 同时渲染（diff 分支不再吞掉错误文本）。
    expect(screen.getByText("old_string 在文件中不存在")).toBeTruthy();
    expect(screen.getByText("old line")).toBeTruthy();
  });

  it("Read 行同样可展开查看结果", () => {
    const { container } = render(
      <ToolRow t={t} row={{ ...editRow, verbKey: "tool.verb.read", diff: undefined, resultText: "file body" }} />,
    );
    fireEvent.click(screen.getByTitle("tool.preview"));
    expect(container.querySelector(".acc-panel")?.getAttribute("data-open")).toBe("true");
    expect(screen.getByText("file body")).toBeTruthy();
  });

  it("流式 Read 收到图片后自动展开，缩略图和文件名均打开对应的文件标签", () => {
    const onOpenFile = vi.fn();
    const running = { ...imageRow, running: true, resultText: undefined, previewRef: undefined };
    const { container, rerender } = render(<ToolRow t={t} row={running} onOpenFile={onOpenFile} />);
    expect(screen.getByTitle("tool.preview")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByAltText(imageRow.title)).toBeNull();
    rerender(<ToolRow t={t} row={imageRow} onOpenFile={onOpenFile} />);
    expect(screen.getByTitle("tool.preview")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("status")).toHaveTextContent("sidebar.files.loading");
    const image = screen.getByAltText(imageRow.title);
    expect(image).toHaveAttribute("src", contentUrl(imageRow.previewRef!.key));
    fireEvent.load(image);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("img", { name: imageRow.title })).toBeVisible();
    expect(container.querySelector("pre, code")).toBeNull();
    expect(screen.queryByText(imageRow.resultText!)).toBeNull();
    fireEvent.click(image);
    fireEvent.click(screen.getByTitle(imageRow.filePath!));
    expect(onOpenFile.mock.calls).toEqual([[imageRow], [imageRow]]);
    expect(screen.getByTitle("tool.preview")).toHaveAttribute("aria-expanded", "true");
  });

  it("手动折叠后预览不可聚焦，后续刷新不会强制重新展开", () => {
    const { rerender } = render(<ToolRow t={t} row={imageRow} onOpenFile={vi.fn()} />);
    const image = screen.getByAltText(imageRow.title);
    fireEvent.load(image);
    fireEvent.click(screen.getByTitle("tool.preview"));
    rerender(<ToolRow t={t} row={{ ...imageRow }} onOpenFile={vi.fn()} />);
    const panel = image.closest(".acc-panel");
    expect(panel).toHaveAttribute("data-open", "false");
    expect(panel).toHaveAttribute("inert");
    expect(screen.queryByRole("img")).toBeNull();
    fireEvent.click(screen.getByText("tool.verb.read"));
    expect(panel).not.toHaveAttribute("inert");
    expect(screen.getByRole("img")).toBeVisible();
  });

  it("模型复用调用编号时，根据执行编号保留各图片的展开状态", () => {
    const first = { ...imageRow, invocationId: "i1" };
    const second = { ...imageRow, invocationId: "i2", title: "other.png", filePath: "other.png" };
    const { rerender } = render(<ToolTimeline t={t} rows={[first, second]} />);
    fireEvent.click(screen.getAllByTitle("tool.preview")[0]!);
    rerender(<ToolTimeline t={t} rows={[second, first]} />);
    expect(screen.getAllByTitle("tool.preview")[0]).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTitle("tool.preview")[1]).toHaveAttribute("aria-expanded", "false");
  });

  it("旧行的位置键和实况编号碰巧一样时，预览展开状态仍只跟随对应实例", () => {
    const live = { ...imageRow, invocationId: "image:0", title: "live.png", filePath: "live.png" };
    const { rerender } = render(<ToolTimeline t={t} rows={[imageRow, live]} />);
    fireEvent.click(screen.getAllByTitle("tool.preview")[1]!);
    rerender(<ToolTimeline t={t} rows={[live]} />);
    expect(screen.getByTitle("tool.preview")).toHaveAttribute("aria-expanded", "false");
  });

  it("加载失败时提示预览不可用，切换图片可恢复，均不显示代码或结果文本", () => {
    const { container, rerender } = render(<ToolRow t={t} row={imageRow} />);
    fireEvent.error(screen.getByAltText(imageRow.title));
    expect(screen.getByRole("status")).toHaveTextContent("tool.imageUnavailable");
    expect(container.querySelector("img, pre, code")).toBeNull();
    expect(screen.queryByText(imageRow.resultText!)).toBeNull();
    const previewRef = { ...imageRow.previewRef!, key: `sha256:${"b".repeat(64)}` };
    rerender(<ToolRow t={t} row={{ ...imageRow, previewRef }} />);
    const next = screen.getByAltText(imageRow.title);
    fireEvent.load(next);
    expect(next).toBeVisible();
    expect(next.closest("button")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each([{ key: "../icon.png" }, { mediaType: "text/plain" }, { byteLength: -1 }])(
    "无效图片引用 %j 不发起加载",
    (invalid) => {
      const row = { ...imageRow, previewRef: { ...imageRow.previewRef!, ...invalid } };
      const { container } = render(<ToolRow t={t} row={row} />);
      expect(screen.getByRole("status")).toHaveTextContent("tool.imageUnavailable");
      expect(container.querySelector("img, pre, code")).toBeNull();
    },
  );

  it("Read 文件预览使用设置中的代码主题和行号偏移", async () => {
    const { container } = render(
      <ToolRow
        t={t}
        row={{
          ...editRow,
          title: "package.json",
          filePath: "package.json",
          verbKey: "tool.verb.read",
          diff: undefined,
          resultText: '49\t{"enabled": true,\n50\t  "count": 2\n51\t}',
        }}
        code={{ light: "one-light", dark: "dracula", lineNumbers: true }}
      />,
    );
    fireEvent.click(screen.getByTitle("tool.preview"));
    await waitFor(() => {
      expect(container.querySelector('[data-streamdown="code-block"]')?.getAttribute("data-language")).toBe("json");
      expect(container.querySelector("code")?.style.counterReset).toBe("line 48");
      expect(container.querySelector("pre span span")?.getAttribute("style")).toContain("--shiki-dark");
    }, { timeout: 30_000 });
    expect(container.textContent).not.toContain("49\t");
  }, 60_000);

  it("终端行展开为命令 + 输出卡", () => {
    render(
      <ToolRow
        t={t}
        row={{
          id: "c2",
          toolName: "Bash",
          verbKey: "tool.verb.bash",
          title: "npm test",
          command: "npm test",
          running: false,
          isError: false,
          resultText: "all green",
        }}
      />,
    );
    fireEvent.click(screen.getByTitle("tool.preview"));
    expect(screen.getByText("npm test", { selector: "pre" })).toBeTruthy();
    expect(screen.getByText("all green")).toBeTruthy();
  });

  it("子代理行（带 invocationId + onOpenSubagent）整行点击直达面板，无下拉展开", () => {
    const onOpenSubagent = vi.fn();
    const { container } = render(
      <ToolRow
        t={t}
        row={{
          id: "c3",
          toolName: "Task",
          verbKey: "tool.verb.task",
          title: "定位渲染",
          invocationId: "inv-9",
          running: true,
          isError: false,
          resultText: "不应出现在时间线",
        }}
        onOpenSubagent={onOpenSubagent}
      />,
    );
    // 主按钮即面板入口（title 提示），点击回传定位线索（关联键+标题+结果文本），不渲染下拉区。
    fireEvent.click(screen.getByTitle("tool.task.openPanel"));
    expect(onOpenSubagent).toHaveBeenCalledWith({
      invocationId: "inv-9",
      title: "定位渲染",
      resultText: "不应出现在时间线",
    });
    expect(container.querySelector(".acc-panel")).toBeNull();
    expect(screen.queryByText("不应出现在时间线")).toBeNull();
  });

  it("缺 invocationId 的子代理行（旧记录）同样可点击：回传标题/结果文本线索，无下拉无结果块", () => {
    const onOpenSubagent = vi.fn();
    const { container } = render(
      <ToolRow
        t={t}
        row={{
          id: "c4",
          toolName: "Task",
          verbKey: "tool.verb.task",
          title: "旧记录",
          running: false,
          isError: false,
          resultText: "历史结论",
        }}
        onOpenSubagent={onOpenSubagent}
      />,
    );
    fireEvent.click(screen.getByTitle("tool.task.openPanel"));
    expect(onOpenSubagent).toHaveBeenCalledWith({ title: "旧记录", resultText: "历史结论" });
    expect(screen.queryByTitle("tool.preview")).toBeNull();
    expect(container.querySelector(".acc-panel")).toBeNull();
    expect(screen.queryByText("历史结论")).toBeNull();
  });

  it("有 invocationId 即面板入口（档案缺失也不退化为可展开行）", () => {
    const onOpenSubagent = vi.fn();
    const { container } = render(
      <ToolRow
        t={t}
        row={{
          id: "c5",
          toolName: "Task",
          verbKey: "tool.verb.task",
          title: "孤儿调用",
          invocationId: "inv-gone",
          running: false,
          isError: false,
          resultText: "落盘前的结论",
        }}
        onOpenSubagent={onOpenSubagent}
      />,
    );
    // 整行即面板入口，点击回传定位线索；不渲染下拉区与只读结果。
    fireEvent.click(screen.getByTitle("tool.task.openPanel"));
    expect(onOpenSubagent).toHaveBeenCalledWith({
      invocationId: "inv-gone",
      title: "孤儿调用",
      resultText: "落盘前的结论",
    });
    expect(container.querySelector(".acc-panel")).toBeNull();
    expect(screen.queryByText("落盘前的结论")).toBeNull();
  });

  it("非子代理行不渲染面板入口", () => {
    render(<ToolRow t={t} row={editRow} onOpenSubagent={() => {}} />);
    expect(screen.queryByTitle("tool.task.openPanel")).toBeNull();
  });

  it("文件行（带 onOpenFile）：文件簇点击回传行模型且不展开；chevron 走内联预览", () => {
    const onOpenFile = vi.fn();
    const fileRow: ToolRowModel = { ...editRow, filePath: "src/styles/app.css" };
    const { container } = render(<ToolRow t={t} row={fileRow} onOpenFile={onOpenFile} />);
    // 文件簇按钮（title = 完整路径）点击 → dock 打开，下拉保持关闭。
    fireEvent.click(screen.getByTitle("src/styles/app.css"));
    expect(onOpenFile).toHaveBeenCalledWith(fileRow);
    expect(container.querySelector(".acc-panel")?.getAttribute("data-open")).toBe("false");
    // chevron 点击 → 现存内联预览，不再回传。
    fireEvent.click(screen.getByTitle("tool.preview"));
    expect(container.querySelector(".acc-panel")?.getAttribute("data-open")).toBe("true");
    expect(screen.getByText("old line")).toBeTruthy();
    expect(onOpenFile).toHaveBeenCalledTimes(1);
  });

  it("文件行缺 onOpenFile 或 filePath 时文件簇留在主按钮内（无独立入口）", () => {
    render(<ToolRow t={t} row={editRow} onOpenFile={() => {}} />);
    expect(screen.queryByLabelText("tool.openFile")).toBeNull();
    render(<ToolRow t={t} row={{ ...editRow, filePath: "src/styles/app.css" }} />);
    expect(screen.queryByLabelText("tool.openFile")).toBeNull();
  });

  it("权限回执是按钮外的独立卡片，文件行点击也不会误触回执", () => {
    const onOpenFile = vi.fn();
    render(
      <ToolRow
        t={t}
        row={{ ...editRow, filePath: "src/styles/app.css", permissionSource: "projectAllow", permissionTarget: "Edit · write · src/styles/app.css" }}
        onOpenFile={onOpenFile}
      />,
    );
    const receipt = screen.getByTestId("permission-receipt");
    expect(receipt.closest("button")).toBeNull();
    expect(receipt).not.toHaveTextContent("tool.verb.edit");
    expect(receipt).toHaveTextContent("Edit · write · src/styles/app.css");
    expect(screen.getByText("permission.receipt.projectAllow")).toBeTruthy();
    fireEvent.click(receipt);
    expect(onOpenFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTitle("src/styles/app.css"));
    expect(onOpenFile).toHaveBeenCalledOnce();
  });

  it.each([
    ["savedAllow", false],
    ["savedDenyNote", true],
    ["planApproved", false],
    ["allowOnce", false],
    ["allowedSession", false],
    ["deniedNote", true],
  ] as const)("%s 回执在收起与展开时都可见且不重复", (permissionSource, isError) => {
    render(<ToolRow t={t} row={{ ...editRow, permissionSource, isError, resultText: "tool failed" }} />);
    expect(screen.getAllByText(`permission.receipt.${permissionSource}`)).toHaveLength(1);
    expect(screen.getByTestId("permission-receipt").closest("button")).toBeNull();
    fireEvent.click(screen.getByTitle("tool.preview"));
    expect(screen.getAllByText(`permission.receipt.${permissionSource}`)).toHaveLength(1);
    expect(screen.getByTestId("permission-receipt").closest(".acc-panel")).toBeNull();
    if (isError) expect(screen.getByText("tool failed")).toBeTruthy();
  });

  it("计划批准显示目标与 after-hint，拒绝附注以纯文本显示且没有额外交互", () => {
    const note = "  请保留验证步骤。\n再提交。  ";
    const { rerender } = render(
      <ToolRow t={t} row={{ ...editRow, toolName: "plan_submit", verbKey: "tool.verb.default", permissionSource: "planApproved", permissionTarget: "整理启动步骤" }} />,
    );
    expect(screen.getByText("整理启动步骤")).toBeTruthy();
    expect(screen.getByText("permission.card.planAfterHint")).toBeTruthy();
    rerender(
      <ToolRow t={t} row={{ ...editRow, permissionSource: "deniedNote", permissionNote: note, resultText: "denied" }} />,
    );
    const quoted = screen.getByTestId("permission-receipt-note");
    expect(quoted.textContent).toBe(note);
    expect(quoted.tagName).toBe("DIV");
    expect(screen.getByTestId("permission-receipt").querySelector("button, a, textarea, input")).toBeNull();
    expect(screen.queryByText("g04.nextRead")).toBeNull();
  });

  it("没有来源的旧工具结果不显示回执", () => {
    render(<ToolRow t={t} row={editRow} />);
    expect(screen.queryByTestId("permission-receipt")).toBeNull();
  });

  it("旧子代理面板轨迹没有 permissionSource 时不显示回执", () => {
    const row = {
      id: "legacy-run",
      toolName: "Read",
      verbKey: "tool.verb.read",
      title: "docs/guide.md",
      running: false,
      isError: false,
    } satisfies ToolRowModel;
    render(<ToolRow t={t} row={row} />);
    expect(screen.queryByText("permission.receipt.projectAllow")).toBeNull();
    expect(screen.queryByText("permission.receipt.projectDeny")).toBeNull();
    expect(screen.queryByText("permission.receipt.sessionGrant")).toBeNull();
    expect(screen.queryByTestId("permission-receipt")).toBeNull();
  });
});
