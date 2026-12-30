// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

interface Display {
  children: string;
  mode: string;
  plugins: { code: object; mermaid: { dark: boolean } };
}

const draw = vi.hoisted(() => vi.fn((props: Display) => props.children));
const highlight = vi.hoisted(() => vi.fn((light: string, dark: string) => ({ light, dark })));
const diagram = vi.hoisted(() => vi.fn(() => ({ dark: document.documentElement.classList.contains("dark") })));
vi.mock("streamdown", () => ({ Streamdown: draw }));
vi.mock("../../lib/shikiPlugin", () => ({ createShikiCodePlugin: highlight }));
vi.mock("../../lib/mermaidPlugin", () => ({ createMermaidPlugin: diagram }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  document.documentElement.classList.remove("dark");
});

afterEach(() => {
  cleanup();
  document.documentElement.classList.remove("dark");
  vi.restoreAllMocks();
});

it("模块加载后无订阅期间切到浅色，首次绘制及后续明暗切换都读取当前根主题", async () => {
  document.documentElement.classList.add("dark");
  const { MarkdownView: CurrentMarkdownView } = await import("./MarkdownView");
  // 模块加载时根为暗色；启动主题在首段挂载前移除 .dark，且没有订阅者。
  document.documentElement.classList.remove("dark");
  const view = render(<CurrentMarkdownView source="body" code={{ light: "day", dark: "night", lineNumbers: true }} />);
  const mermaidThemes = () => draw.mock.calls.map(([item]) => item.plugins.mermaid.dark);
  expect(mermaidThemes()).toEqual([false]);
  await act(async () => { document.documentElement.classList.add("dark"); });
  expect(mermaidThemes().at(-1)).toBe(true);
  await act(async () => { document.documentElement.classList.remove("dark"); });
  expect(mermaidThemes().at(-1)).toBe(false);
  view.unmount();
});

it("多个段共享根主题观察者与外观插件，流式增量保留引用，最后一段卸载后释放", async () => {
  const watch = vi.spyOn(MutationObserver.prototype, "observe");
  const stop = vi.spyOn(MutationObserver.prototype, "disconnect");
  const { MarkdownView: CurrentMarkdownView } = await import("./MarkdownView");
  const code = { light: "day", dark: "night", lineNumbers: true };
  const fixed = Array.from({ length: 50 }, (_, i) => <CurrentMarkdownView key={i} source={"p" + i} code={code} />);
  const body = (tail: string, final = false) =>
    <>{!final && fixed}<CurrentMarkdownView key="tail" source={tail} animated={!final} code={code} /></>;
  const view = render(body("a"));
  expect(watch.mock.calls.filter(([root]) => root === document.documentElement)).toHaveLength(1);
  expect(highlight).toHaveBeenCalledTimes(1);
  expect(diagram).toHaveBeenCalledTimes(1);
  const before = draw.mock.calls.at(-1)![0].plugins;
  expect(before.mermaid.dark).toBe(false);
  view.rerender(body("b"));
  expect(draw.mock.calls.at(-1)![0].plugins).toBe(before);
  await act(async () => { document.documentElement.classList.add("dark"); });
  expect(draw.mock.calls.slice(-51).every(([item]) => item.plugins.mermaid.dark)).toBe(true);
  expect(highlight).toHaveBeenCalledTimes(1);
  expect(diagram).toHaveBeenCalledTimes(2);
  const observer = watch.mock.contexts[0];
  view.rerender(body("b", true));
  expect(draw.mock.calls.at(-1)![0].mode).toBe("static");
  expect(stop.mock.contexts).not.toContain(observer);
  view.unmount();
  expect(stop.mock.contexts).toContain(observer);
});
