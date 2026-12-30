// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { appendText, type ChatMessage, type MessagePart } from "../../../../shared/ipc";
import * as pairing from "../../../../shared/toolPairing";
import { createT } from "../../lib/i18n";
import type { SubagentRun, SubagentRunEntry } from "../../state/subagentRuns";
import * as runTools from "../../state/subagentTools";
import { MessageItem } from "../MessageItem";
import { RunConversation } from "../dock/RunConversation";
import * as partition from "./segmentParts";
import * as grouping from "./toolGrouping";

const draw = vi.hoisted(() => vi.fn((text: string) => text));
vi.mock("streamdown", () => ({ Streamdown: ({ children }: { children: string }) => <div>{draw(children)}</div> }));
vi.mock("../../lib/shikiPlugin", () => ({ createShikiCodePlugin: () => ({}) }));
vi.mock("../../lib/mermaidPlugin", () => ({ createMermaidPlugin: () => ({}) }));

const stream = grouping.streamDisplayFromSettings(null);
const t = createT("zh-CN");
const call = (id: string): MessagePart =>
  ({ type: "toolCall", id, invocationId: id, toolName: "Read", args: { path: "p/" + id + ".ts" } });
const result = (id: string): MessagePart =>
  ({ type: "toolResult", invocationId: id, toolCallId: id, isError: false, content: "result " + id });
const assistant = (parts: MessagePart[]): ChatMessage =>
  ({ id: "assistant", role: "assistant", streaming: true, parts, createdAt: 1 });
const text = (value: string): MessagePart => ({ type: "text", text: value });

afterEach(() => {
  cleanup();
  draw.mockClear();
  vi.restoreAllMocks();
});

it("正文增量只处理活动尾段，百条已展开工具不重新分段、配对、分组或绘制", () => {
  const segments = vi.spyOn(partition, "segmentParts");
  const pairs = vi.spyOn(pairing, "pairToolCalls");
  const groups = vi.spyOn(grouping, "groupToolRows");
  const ids = Array.from({ length: 100 }, (_, n) => String(n));
  const translate = vi.fn(t);
  let message = assistant([text("static"), { type: "thinking", text: "decided" },
    ...ids.map(call), ...ids.map(result).reverse(), text("end")]);
  const props = { stream, t: translate, onOpenFile: vi.fn() };
  const view = render(<MessageItem {...props} message={message} />);
  fireEvent.click(screen.getByTestId("tool-group-toggle"));
  const action = screen.getAllByTestId("tool-row-toggle")[93]!;
  fireEvent.click(action);
  action.focus();
  expect(screen.getByTestId("tool-row-result")).toHaveTextContent("result 93");
  translate.mockClear();
  draw.mockClear();
  for (let n = 0; n < 5; n++) {
    message = { ...message, parts: appendText(message.parts, String(n)) };
    view.rerender(<MessageItem {...props} message={message} />);
  }
  expect(screen.getByText("end01234")).toBeInTheDocument();
  expect(action).toHaveFocus();
  expect(screen.getByTestId("tool-row-result")).toHaveTextContent("result 93");
  expect(pairs).toHaveBeenCalledTimes(1);
  expect(groups).toHaveBeenCalledTimes(1);
  expect(segments.mock.calls.filter(([parts]) => parts.some(part => part.type === "toolCall"))).toHaveLength(1);
  expect(translate).not.toHaveBeenCalledWith("tool.verb.read");
  expect(translate).not.toHaveBeenCalledWith("chat.thinking.label");
  expect(draw.mock.calls.flat()).toEqual(["end0", "end01", "end012", "end0123", "end01234"]);
});

it("不复用已经失效的权限边界、调用、回执、显示偏好及文件回调", () => {
  const base = assistant([call("a"), call("b"), text("end")]);
  const before = vi.fn();
  const after = vi.fn();
  const view = render(<MessageItem message={base} stream={stream} t={t} onOpenFile={before} />);
  fireEvent.click(screen.getByTestId("tool-group-toggle"));
  view.rerender(<MessageItem message={base} stream={stream} t={t} onOpenFile={after} />);
  fireEvent.click(screen.getAllByTestId("tool-row-file")[1]!);
  expect(before).not.toHaveBeenCalled();
  expect(after).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invocationId: "b" }));
  const pending = { ...stream, pendingByMessage: new Map([[base.id, new Set(["a"])]]) };
  view.rerender(<MessageItem message={base} stream={pending} t={t} />);
  expect(screen.queryByTestId("tool-group-toggle")).toBeNull();
  const updated = { ...base, parts: [call("c"), base.parts[1]!, result("b"), text("end")] };
  const flat = { ...stream, grouping: { ...stream.grouping, explore: false } };
  view.rerender(<MessageItem message={updated} stream={flat} t={t} />);
  expect(screen.getAllByTestId("tool-row").map(node => node.dataset.invocationId)).toEqual(["c", "b"]);
  fireEvent.click(screen.getAllByTestId("tool-row-toggle")[1]!);
  expect(screen.getByTestId("tool-row-result")).toHaveTextContent("result b");
  const done = { ...updated, streaming: false };
  view.rerender(<MessageItem message={done} stream={flat} t={t} />);
  expect(screen.getByText(t("tool.result.missing"))).toBeInTheDocument();
  view.rerender(<MessageItem message={done} stream={stream} t={t} />);
  expect(screen.getByTestId("tool-group-toggle")).toBeInTheDocument();
});

it("子会话正文增长时保留已配对行与静态正文，切换原卡或回调立即生效", () => {
  const pairs = vi.spyOn(runTools, "indexRunTools");
  const groups = vi.spyOn(grouping, "groupToolRows");
  const translate = vi.fn(t);
  const entries: SubagentRunEntry[] = [
    { kind: "text", text: "closed" }, { kind: "thinking", text: "decided" },
    ...["a", "b"].map((invocationId): SubagentRunEntry => ({ kind: "tool",
      tool: { phase: "call", at: 1, invocationId, name: "Read", args: { path: invocationId + ".ts" } },
    })),
  ];
  const run: SubagentRun = { childId: "child", parentSessionId: "session", description: "d",
    startedAt: 1, status: "running", text: "closed", closedTextLength: 6, entries };
  const props = { t: translate, stream, onBack: vi.fn(), onOpenFile: vi.fn() };
  const view = render(<RunConversation {...props} run={run} />);
  fireEvent.click(screen.getByTestId("tool-group-toggle"));
  translate.mockClear();
  draw.mockClear();
  view.rerender(<RunConversation {...props} run={{ ...run, text: "closed more" }} />);
  expect(screen.getByText("more")).toBeInTheDocument();
  expect(draw.mock.calls.flat()).toEqual([" more"]);
  expect(pairs).toHaveBeenCalledTimes(1);
  expect(groups).toHaveBeenCalledTimes(1);
  expect(translate).not.toHaveBeenCalledWith("tool.verb.read");
  expect(translate).not.toHaveBeenCalledWith("chat.thinking.label");
  const onOpenFile = vi.fn();
  view.rerender(<RunConversation {...props} run={run} onOpenFile={onOpenFile}
    stream={{ ...stream, pendingInvocations: new Set(["b"]) }} />);
  expect(screen.queryByTestId("tool-group-toggle")).toBeNull();
  fireEvent.click(screen.getAllByTestId("tool-row-file")[1]!);
  expect(props.onOpenFile).not.toHaveBeenCalled();
  expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invocationId: "b" }));
});
