// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ContextMeter, contextAccentClass, formatTokenCount } from "./ContextMeter";
import type { ChatContextUsageSnapshot } from "../../../../shared/ipc";
import { createT } from "../../lib/i18n";

afterEach(cleanup);

const t = (key: string) => key;

const base: ChatContextUsageSnapshot = {
  inputTokens: 64_000,
  breakdown: { systemPrompt: 2_240, skills: 0, systemTools: 16_768, mcpTools: 27_776, messages: 9_088, other: 5_248 },
  cache: { inputTokens: 1_000_000, cachedInputTokens: 978_000, coverage: { version: 1, reported: 2, requests: 2 } },
  contextWindow: 1_000_000,
};

const snap = (over: Partial<ChatContextUsageSnapshot> = {}): ChatContextUsageSnapshot => ({
  ...base,
  ...over,
  breakdown: { ...base.breakdown, ...(over.breakdown ?? {}) },
  cache: { ...base.cache, ...(over.cache ?? {}) },
});

describe("ContextMeter", () => {
  it("渲染触发环，点击后弹层头行按万格式给总量与百分比", async () => {
    render(<ContextMeter t={t} snapshot={snap()} />);
    expect(screen.getByTestId("chat-context-meter")).toBeDefined();
    fireEvent.click(screen.getByTestId("chat-context-meter"));
    expect(await screen.findByText("chat.contextMeter.title")).toBeDefined();
    expect(screen.getByText("6.4万 / 100万 (6.4%)")).toBeDefined();
  });

  it("opens without usage and updates the open panel when usage arrives", async () => {
    const view = render(<ContextMeter t={t} snapshot={null} />);
    fireEvent.click(screen.getByTestId("chat-context-meter"));
    expect(await screen.findByText("chat.contextMeter.unavailable")).toBeDefined();
    view.rerender(<ContextMeter t={t} snapshot={snap()} />);
    expect(screen.queryByText("chat.contextMeter.unavailable")).toBeNull();
    expect(screen.getByText("6.4万 / 100万 (6.4%)")).toBeDefined();
    fireEvent.click(screen.getByTestId("chat-context-meter"));
    expect(screen.queryByText("chat.contextMeter.title")).toBeNull();
  });

  it("pct=0 不渲染弧 circle（round 线帽 + 零长虚线会画出圆点）；pct>0 底环+弧", () => {
    const zero = render(<ContextMeter t={t} snapshot={null} />);
    expect(zero.container.querySelectorAll("circle")).toHaveLength(1); // 只有底环
    const filled = render(<ContextMeter t={t} snapshot={snap()} />);
    expect(filled.container.querySelectorAll("circle")).toHaveLength(2); // 底环 + 弧
  });

  it("open=false 不渲染任何内容", () => {
    render(<ContextMeter t={t} snapshot={snap()} open={false} />);
    expect(screen.queryByTestId("chat-context-meter")).toBeNull();
    expect(screen.queryByTestId("context-category-row")).toBeNull();
  });

  it("分类行按占比降序、零值隐藏，缓存占比按可信累计值显示", () => {
    render(<ContextMeter t={t} snapshot={snap()} open />);
    const rows = screen.getAllByTestId("context-category-row").map((el) => el.textContent);
    // 降序：mcpTools(27776) > systemTools(16768) > messages(9088) > other(5248) > systemPrompt(2240)
    expect(rows).toHaveLength(5);
    expect(rows[0]).toContain("chat.contextMeter.mcpTools");
    expect(rows[1]).toContain("chat.contextMeter.systemTools");
    expect(rows[4]).toContain("chat.contextMeter.systemPrompt");
    // 零值类（skills=0）不渲染
    expect(screen.queryByText("chat.contextMeter.skills")).toBeNull();
    expect(screen.getByText("chat.contextMeter.readRatio")).toBeDefined();
    expect(screen.getByText("97.8%")).toBeDefined();
    expect(screen.getByTestId("context-cache-input")).toHaveTextContent("1,000,000");
    expect(screen.getByTestId("context-cache-read")).toHaveTextContent("978,000");
  });

  it("没有可信读取时解释缺报，contextWindow 缺失显示 — 且省略总百分比", () => {
    render(
      <ContextMeter
        t={createT("zh-CN")}
        snapshot={snap({ cache: { inputTokens: 0, cachedInputTokens: 0, coverage: { version: 1, reported: 0, requests: 2 } }, contextWindow: undefined })}
        open
      />,
    );
    expect(screen.getByText("缓存读取占比")).toBeVisible();
    expect(screen.getByTestId("context-cache-ratio")).toHaveTextContent("—");
    expect(screen.getByText("覆盖 0 / 2 次请求")).toBeVisible();
    expect(screen.getByText("服务未返回缓存读取量。")).toBeVisible();
    expect(screen.queryByTestId("context-cache-input")).toBeNull();
    expect(screen.queryByTestId("context-cache-read")).toBeNull();
    // 头行 = 总量 / 「—」分母（总百分比省略）；span 直属文本节点拼接后匹配。
    expect(screen.getByText("6.4万 / —")).toBeDefined();
    expect(screen.queryByText(/6\.4%/)).toBeNull();
  });

  it("当前窗口容量独立于跨请求累计缓存占比，部分覆盖不折抵已核实读数", () => {
    const partial = snap({ inputTokens: 3840, contextWindow: 16384, cache: {
      inputTokens: 1200, cachedInputTokens: 820, coverage: { version: 1, reported: 2, requests: 3 },
    } });
    const view = render(<ContextMeter t={createT("zh-CN")} snapshot={partial} open />);
    expect(screen.getByText("3.8k / 1.6万 (23.4%)")).toBeVisible();
    expect(screen.getByText("缓存读取占比")).toBeVisible();
    expect(screen.getByText("已核实请求的输入")).toBeVisible();
    expect(screen.getByText("其中缓存读取")).toBeVisible();
    expect(screen.getByText("覆盖 2 / 3 次请求")).toBeVisible();
    expect(screen.getByText("仅按有完整回报的请求计算。")).toBeVisible();
    const cache = within(screen.getByTestId("context-cache"));
    expect(cache.getByText("68.3%")).toBeVisible();
    expect(cache.getByText("1,200")).toBeVisible();
    expect(cache.getByText("820")).toBeVisible();
    view.rerender(<ContextMeter t={createT("en-US")} snapshot={partial} open />);
    expect(screen.getByText("3.8k / 16.4k (23.4%)")).toBeVisible();
    expect(screen.getByText("Cache read share")).toBeVisible();
    expect(screen.getByText("Input from verified requests")).toBeVisible();
    expect(screen.getByText("Read from cache")).toBeVisible();
    expect(screen.getByText("2 of 3 requests covered")).toBeVisible();
    expect(screen.getByText("Based on complete reports only.")).toBeVisible();
    expect(document.body).not.toHaveTextContent(/[\u4e00-\u9fff]/);
  });

  it("旧记录不推断为零，明确零、混合历史、零分母三者分别解释", () => {
    const en = createT("en-US");
    const usage = (cache: ChatContextUsageSnapshot["cache"]) =>
      <ContextMeter t={en} snapshot={{ ...base, cache }} open />;
    const old = { inputTokens: 1200, cachedInputTokens: 0 };
    const view = render(usage(old));
    const cache = within(screen.getByTestId("context-cache"));
    expect(cache.getByText("—")).toBeVisible();
    expect(cache.getByText(/Older records lack/)).toBeVisible();
    expect(cache.queryByText("0.0%")).toBeNull();
    expect(cache.queryByTestId("context-cache-coverage")).toBeNull();
    view.rerender(usage({ ...old, coverage: { version: 1, reported: 2, requests: 2 } }));
    expect(cache.getByText("0.0%")).toBeVisible();
    expect(cache.getByText("2 of 2 requests covered")).toBeVisible();
    expect(cache.getByText("0")).toBeVisible();
    view.rerender(usage({ ...old, coverage: { version: 1, reported: 2, legacy: true } }));
    expect(cache.getByText("0.0%")).toBeVisible();
    expect(cache.getByText("Only 2 verified requests are included. The historical total is unknown.")).toBeVisible();
    expect(cache.queryByTestId("context-cache-coverage")).toBeNull();
    view.rerender(usage({ inputTokens: 0, cachedInputTokens: 0, coverage: { version: 1, reported: 1, requests: 1 } }));
    expect(cache.getByText("—")).toBeVisible();
    expect(cache.getByText("Verified input is zero. The share is unavailable.")).toBeVisible();
    expect(cache.queryByText("0.0%")).toBeNull();
  });

  it("无快照和只保留请求计数的内部快照均不显示缓存区，当前容量正常时才出现", async () => {
    const en = createT("en-US");
    const only = { ...base, cacheOnly: true as const };
    const view = render(<ContextMeter t={en} snapshot={only} />);
    const trigger = screen.getByTestId("chat-context-meter");
    expect(trigger.querySelectorAll("circle")).toHaveLength(1);
    fireEvent.click(trigger);
    const panel = await screen.findByRole("dialog", { name: "Context capacity" });
    expect(panel).toHaveTextContent("Context usage is not available yet.");
    expect(screen.queryByTestId("context-cache")).toBeNull();
    view.rerender(<ContextMeter t={en} snapshot={base} />);
    expect(screen.getByTestId("context-cache-ratio")).toHaveTextContent("97.8%");
    expect(panel).toHaveFocus();
    view.rerender(<ContextMeter t={en} snapshot={null} />);
    expect(screen.queryByTestId("context-cache")).toBeNull();
    expect(panel).toHaveFocus();
  });

  it.each(["Escape", "Tab", "Shift+Tab"])("键盘关闭 %s 后回到入口，长按不重复切换", async key => {
    render(<ContextMeter t={createT("en-US")} snapshot={snap()} />);
    const trigger = screen.getByTestId("chat-context-meter");
    trigger.focus();
    expect(fireEvent.keyDown(trigger, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(trigger, { key: " ", repeat: true })).toBe(false);
    fireEvent.click(trigger);
    const panel = await screen.findByRole("dialog", { name: "Context capacity" });
    expect(panel).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(panel, { key: key === "Escape" ? key : "Tab", shiftKey: key === "Shift+Tab" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("焦点交回输入框时收起，关闭浮层不抢回焦点", async () => {
    render(<><textarea defaultValue="draft" /><ContextMeter t={createT("zh-CN")} snapshot={base} /></>);
    const trigger = screen.getByTestId("chat-context-meter");
    const input = screen.getByRole("textbox");
    fireEvent.click(trigger);
    const panel = await screen.findByRole("dialog", { name: "上下文容量" });
    expect(panel).toHaveFocus();
    fireEvent.pointerDown(input);
    act(() => input.focus());
    fireEvent.click(input);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(input).toHaveValue("draft");
    expect(input).toHaveFocus();
  });

  it("阈值配色：<60 accent / 60–85 warn / ≥85 err（边界值归属橙/红）", () => {
    expect(contextAccentClass(0.5)).toBe("accent");
    expect(contextAccentClass(0.5999)).toBe("accent");
    expect(contextAccentClass(0.6)).toBe("warn");
    expect(contextAccentClass(0.7)).toBe("warn");
    expect(contextAccentClass(0.8499)).toBe("warn");
    expect(contextAccentClass(0.85)).toBe("err");
    expect(contextAccentClass(0.9)).toBe("err");
  });

  it("数字格式化：亿/万/k/原值，去尾零", () => {
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(1000)).toBe("1k");
    expect(formatTokenCount(1500)).toBe("1.5k");
    expect(formatTokenCount(64_000)).toBe("6.4万");
    expect(formatTokenCount(1_000_000)).toBe("100万");
    expect(formatTokenCount(100_000_000)).toBe("1亿");
    expect(formatTokenCount(240_000_000)).toBe("2.4亿");
  });
});
