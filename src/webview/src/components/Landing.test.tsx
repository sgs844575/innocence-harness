// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useLandingInput } from "./landing/useLandingInput";
import { createComposerDrafts } from "../state/composerDrafts";
import { Landing } from "./Landing";
import type { ComposerDraft } from "./Composer";
import type { ChatContextUsageSnapshot } from "../../../shared/ipc";
import { zhCN } from "../lib/i18n";

afterEach(cleanup);

const t = (key: string) => zhCN[key] ?? key;
const contextUsage: ChatContextUsageSnapshot = {
  inputTokens: 320,
  contextWindow: 1000,
  breakdown: { systemPrompt: 0, skills: 0, systemTools: 0, mcpTools: 0, messages: 320, other: 0 },
  cache: { inputTokens: 320, cachedInputTokens: 0 },
};

function renderLanding(extra: Partial<Parameters<typeof Landing>[0]> = {}) {
  return render(
    <Landing
      t={t}
      appName="InnocenceHarness"
      pendingProject=""
      branch={null}
      recentProjects={[]}
      onPickProject={() => {}}
      onOpenProjectDir={() => {}}
      settings={null}
      streaming={false}
      onPatchSettings={() => {}}
      onSend={() => {}}
      onStop={() => {}}
      onQuickPick={() => {}}
      {...extra}
    />,
  );
}

function DraftLanding({ onSend }: { onSend: Parameters<typeof Landing>[0]["onSend"] }) {
  const [draft, setDraft] = useState<ComposerDraft>();
  return (
    <Landing
      t={t}
      appName="InnocenceHarness"
      pendingProject=""
      branch={null}
      recentProjects={[]}
      onPickProject={() => {}}
      onOpenProjectDir={() => {}}
      settings={null}
      streaming={false}
      onPatchSettings={() => {}}
      onSend={onSend}
      onStop={() => {}}
      draft={draft}
      onQuickPick={(prompt) => setDraft({ text: prompt, nonce: 1 })}
    />
  );
}

describe("Landing", () => {
  it("渲染 display 问候语、副标题、输入卡与四张建议卡片", () => {
    renderLanding();
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading.textContent?.length).toBeGreaterThan(0);
    expect(heading.className).toContain("text-(length:--font-size-display)");
    expect(screen.getByText(zhCN["landing.subtitle"])).toBeTruthy();
    for (const [label, description] of [
      ["周报总结", "landing.quick.weekly.desc"],
      ["报错修复", "landing.quick.bugfix.desc"],
      ["PPT 制作", "landing.quick.slides.desc"],
      ["闲时任务", "landing.quick.idle.desc"],
    ]) {
      expect(screen.getByRole("button", { name: new RegExp(label) })).toBeTruthy();
      expect(screen.getByText(zhCN[description!]!)).toBeTruthy();
    }
  });

  it("建议卡片只注入草稿，不触发发送", () => {
    const onSend = vi.fn();
    render(<DraftLanding onSend={onSend} />);
    fireEvent.click(screen.getByRole("button", { name: /闲时任务/ }));
    expect(screen.getByRole("textbox")).toHaveValue(zhCN["chat.quick.idle.prompt"]);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("状态行：无项目显示快捷键提示与 0% 上下文环", () => {
    renderLanding();
    const status = screen.getByTestId("landing-status-row");
    expect(status).toHaveTextContent(zhCN["composer.keyboardHint"]);
    expect(status).toHaveTextContent("0%");
    expect(screen.getByTestId("chat-context-meter")).toBeTruthy();
  });

  it("状态行：有项目显示路径与上下文百分比", () => {
    renderLanding({ pendingProject: "D:/repo", contextUsage });
    const status = screen.getByTestId("landing-status-row");
    expect(status).toHaveTextContent("D:/repo");
    expect(status).toHaveTextContent("32%");
  });

  it("只计请求的快照保持落地页 0% 占位", () => {
    const internal = { ...contextUsage, cacheOnly: true as const };
    renderLanding({ contextUsage: internal });
    expect(screen.getByTestId("landing-status-row")).toHaveTextContent("0%");
    expect(screen.getByTestId("chat-context-meter").querySelectorAll("circle")).toHaveLength(1);
  });

  it("选中 Git 项目时渲染分支胶囊", () => {
    renderLanding({ pendingProject: "D:/x/InnocenceCode", branch: "main" });
    expect(screen.getByText("main")).toBeTruthy();
    expect(screen.getByText("InnocenceCode")).toBeTruthy();
  });
});

it("离开欢迎页去核对其他会话，返回时原未发草稿仍在且不会自动执行", () => {
  const onSend = vi.fn();
  const composerDrafts = createComposerDrafts();
  const first = renderLanding({ composerDrafts, onSend, draft: { text: "Suggestion", nonce: 1 } });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Follow up draft" } });
  first.unmount();
  renderLanding({ composerDrafts, onSend });
  expect(screen.getByRole("textbox")).toHaveValue("Follow up draft");
  expect(onSend).not.toHaveBeenCalled();
});

it.each([["D:/b", "chat"], ["D:/a", "workbench"], ["D:/a", "skill"]] as const)(
  "欢迎页项目或来源变化不移交未发送内容 %s %s", (project, draftSource) => {
    const composerDrafts = createComposerDrafts(), onSend = vi.fn();
    const acquire = vi.spyOn(composerDrafts, "acquire");
    const initial = { pendingProject: "D:/a", composerDrafts, onSend };
    renderLanding(initial).unmount();
    composerDrafts.write(acquire.mock.calls[0]![0], {
      text: "Private draft",
      attachments: [{ part: { type: "attachment", name: "Private.txt", representations: [],
        source: { key: "sha256:" + "a".repeat(64), mediaType: "text/plain", byteLength: 1 } },
        preview: { kind: "text" }, warnings: [] }],
    });
    const other = renderLanding({ composerDrafts, onSend, pendingProject: project, draftSource,
      ...(draftSource === "workbench" && { draft: { text: "New task", nonce: 1 } }) });
    expect(screen.queryByText("Private.txt")).toBeNull();
    expect(screen.getByRole("textbox")).toHaveValue(draftSource === "workbench" ? "New task" : "");
    other.unmount();
    renderLanding(initial);
    expect(screen.getByRole("textbox")).toHaveValue("Private draft");
    expect(screen.getByText("Private.txt")).toBeVisible();
    expect(onSend).not.toHaveBeenCalled();
  },
);

it("首次配置到达时不丢输入，后续明确换默认项目时隔离草稿", () => {
  function Page({ root }: { root?: string }) {
    const { props } = useLandingInput(true, root);
    return <Landing {...props} t={t} appName="Workbench" pendingProject="" branch={null}
      recentProjects={[]} onPickProject={vi.fn()} onOpenProjectDir={vi.fn()}
      settings={root == null ? null : { workspaceRoot: root, profiles: [] } as never} streaming={false}
      onPatchSettings={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} />;
  }
  const page = render(<Page />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "First draft" } });
  page.rerender(<Page root="A" />);
  expect(screen.getByRole("textbox")).toHaveValue("First draft");
  page.rerender(<Page root="" />);
  expect(screen.getByRole("textbox")).toHaveValue("");
  page.rerender(<Page root="A" />);
  expect(screen.getByRole("textbox")).toHaveValue("First draft");
});
