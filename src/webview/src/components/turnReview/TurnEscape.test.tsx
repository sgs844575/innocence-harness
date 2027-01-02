// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { TurnReviewCommandPort, TurnReviewResult, TurnReviewView } from "../../../../shared/turnReviewIpc";
import { createT } from "../../lib/i18n";
import { useTurnReview } from "../../state/useTurnReview";
import { RightDock } from "../RightDock";
import { TurnReviewPanel } from "./TurnReviewPanel";

afterEach(cleanup);

const t = createT("zh-CN");
const message = { id: "reply", role: "assistant" as const, createdAt: 1, parts: [] };
const file = "src/review.ts";
const view: TurnReviewView = { state: "recorded", version: "current", issues: [], files: [{
  id: "file", path: file, change: "modified", sources: ["edit"], status: "pending", kind: "text",
  hunks: [
    { ref: "h", id: "block", before: "before", after: "after", oldStart: 3, newStart: 3, context: [] },
    { ref: "h2", id: "block2", before: "old", after: "new", oldStart: 30, newStart: 30, context: [] },
  ],
}] };
const preview: TurnReviewResult = { state: "approval", ticket: "token", workspaceRoot: "sample",
  files: [{ path: file, change: "modified", hunks: [{ index: 1, line: 3 }] }] };

function Review({ command }: { command: TurnReviewCommandPort }) {
  const [open, setOpen] = useState(false);
  const review = useTurnReview("session", open, () => setOpen(true));
  return <>
    <button onClick={event => review.openTurn(message.id, event.currentTarget)}>Review</button>
    {open && <RightDock t={t} tabs={[{ id: "review", kind: "review", createdAt: 1 }]} activeTabId="review"
      onCloseDock={() => setOpen(false)} onActivateTab={vi.fn()} onCloseTab={vi.fn()} onNewTab={vi.fn()}
      runs={[]} renderBrowserTab={() => null} renderAuxTab={() => null} renderTerminalTab={() => null}
      renderReviewTab={() => <TurnReviewPanel t={t} sessionId="session" target={review.target}
        load={async () => view} command={command} messages={[message]}>{null}</TurnReviewPanel>} />}
  </>;
}

const escape = (extra?: KeyboardEventInit) => fireEvent.keyDown(document.activeElement!, { key: "Escape", ...extra });
const restore = () => screen.getByRole("button", { name: "还原区块…" });

async function start() {
  let resolve!: (reply: TurnReviewResult) => void;
  const pending = new Promise<TurnReviewResult>(done => { resolve = done; });
  const command = vi.fn<TurnReviewCommandPort>().mockResolvedValueOnce(preview).mockReturnValueOnce(pending);
  render(<Review command={command} />);
  const trigger = screen.getByText("Review");
  fireEvent.click(trigger);
  const item = await screen.findByRole("checkbox", { name: /选择区块 1/ });
  fireEvent.click(item);
  const button = restore();
  fireEvent.click(button);
  await screen.findByRole("dialog");
  return { command, trigger, button, item, resolve };
}

it("还原确认、选择、审查面板各消费一次独立 Esc，归焦不等待旧回执", async () => {
  const { command, trigger, button, item, resolve } = await start();
  escape({ repeat: true });
  escape({ isComposing: true });
  escape({ keyCode: 229 });
  expect(command).toHaveBeenCalledOnce();
  expect(screen.getByRole("dialog")).toBeVisible();
  // 连续派发，无计时器或异步等待。
  escape();
  expect(button).toHaveFocus();
  expect(item).toHaveAttribute("aria-checked", "true");
  escape({ repeat: true });
  expect(button).toHaveFocus();
  expect(item).toHaveAttribute("aria-checked", "true");
  escape();
  expect(item).toHaveAttribute("aria-checked", "false");
  const filter = screen.getByRole("textbox");
  expect(filter).toHaveFocus();
  escape({ repeat: true });
  expect(filter).toHaveFocus();
  escape();
  expect(trigger).toHaveFocus();
  expect(screen.queryByTestId("right-dock")).toBeNull();
  expect(command).toHaveBeenCalledTimes(2);
  expect(command).toHaveBeenLastCalledWith({ action: "answer", approve: false, sessionId: "session", messageId: "reply", ticket: "token" });
  await act(async () => resolve({ state: "cancelled" }));
  expect(trigger).toHaveFocus();
});

it("迟到的取消不能覆盖新选择，长按 Esc 也不会清空筛选", async () => {
  const { item, resolve } = await start();
  escape();
  escape();
  fireEvent.click(item);
  const input = screen.getByRole("textbox");
  input.focus();
  fireEvent.change(input, { target: { value: "review" } });
  escape({ repeat: true });
  expect(input).toHaveValue("review");
  await act(async () => resolve({ state: "error", reason: "stale" }));
  expect(input).toHaveFocus();
  expect(item).toHaveAttribute("aria-checked", "true");
  expect(screen.queryByRole("alert")).toBeNull();
});
