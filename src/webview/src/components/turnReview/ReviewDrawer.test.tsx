// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { TurnReviewView } from "../../../../shared/turnReviewIpc";
import { useTurnReview } from "../../state/useTurnReview";
import { AppShell } from "../AppShell";
import { RightDock } from "../RightDock";
import { TurnReviewPanel } from "./TurnReviewPanel";

const initialWidth = window.innerWidth;
function viewport(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  fireEvent(window, new Event("resize"));
}
afterEach(() => { cleanup(); viewport(initialWidth); });

const t = (key: string) => key;
const noop = () => {};
const load = async (): Promise<TurnReviewView> => ({
  state: "recorded", issues: [],
  files: [{
    path: "src/a.ts", change: "created", sources: ["write"], kind: "text",
    hunks: [{ ref: "file", oldStart: 1, newStart: 1, before: "", after: "text", context: [] }],
  }],
});

function ReviewShell() {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState("review");
  const close = () => setOpen(false);
  const activate = (kind: string) => { setActive(kind); setOpen(true); };
  const { target, openTurn } = useTurnReview("session", open, activate, active === "review");
  return (
    <AppShell
      titleBar={() => <button onClick={() => activate("review")}>title</button>}
      sidebar={<button>sidebar</button>} onNewSession={noop} onOpenSearch={noop}
      main={() => <button onClick={(event) => openTurn("a", event.currentTarget)}>chat</button>}
      dockOpen={open} onCloseReviewDrawer={active === "review" ? close : undefined}
      dock={<RightDock
        t={t} activeTabId={active} badges={{ review: 6 }} runs={[]} onActivateTab={activate}
        tabs={[
          { id: "review", kind: "review", createdAt: 0 },
          { id: "todo", kind: "todo", createdAt: 0 },
          { id: "aux", kind: "aux", createdAt: 0 },
        ]}
        renderReviewTab={() => open && <TurnReviewPanel
          t={t} sessionId="session" messages={[{ id: "a", role: "assistant", parts: [], createdAt: 0 }]}
          target={target} load={load}
        ><button>workspace</button></TurnReviewPanel>}
        renderAuxTab={() => <button>hidden tab</button>} renderTerminalTab={() => null} renderBrowserTab={() => null}
        onCloseDock={close} onNewTab={activate} onCloseTab={noop}
      />}
    />
  );
}

async function openReview(width: number) {
  viewport(width);
  render(<ReviewShell />);
  const opener = screen.getByRole("button", { name: "chat" });
  opener.focus();
  fireEvent.click(opener);
  await screen.findByText("text");
  const first = screen.getByRole("tab", { name: /capsule.changes/ });
  const last = screen.getByRole("group", { name: "turnReview.line" });
  return { first, last, opener };
}

describe("窄窗审查抽屉", () => {
  it.each([480, 1084])("%ipx 背景不可操作，焦点双向循环，Esc 关闭并返回聊天入口", async (width) => {
    const { first, last, opener } = await openReview(width);
    expect(screen.getByRole("main")).toHaveAttribute("inert");
    expect(screen.getByText("sidebar").closest("[inert]")).not.toBeNull();
    expect(screen.getByTestId("review-drawer-shade")).toHaveAttribute("aria-hidden", "true");
    first.focus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Escape" });
    await waitFor(() => expect(opener).toHaveFocus());
    expect(screen.getByRole("main")).not.toHaveAttribute("inert");
    expect(screen.queryByTestId("review-drawer-shade")).toBeNull();
  });

  it("筛选、轮次下拉和信息对话框优先处理 Escape，点击遮罩只关闭抽屉", async () => {
    const { opener } = await openReview(480);
    const input = screen.getByRole("textbox", { name: "turnReview.filter" });
    fireEvent.change(input, { target: { value: "src" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input).toHaveValue("");
    const select = screen.getByRole("button", { name: /turnReview.selectTurn/ });
    fireEvent.keyDown(select, { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("button", { name: "turnReview.turn" })).toHaveFocus());
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(select).toHaveFocus());
    const info = screen.getByRole("button", { name: "turnReview.snapshotInfo" });
    fireEvent.click(info);
    const done = screen.getByRole("button", { name: "turnReview.done" });
    expect(done).toHaveFocus();
    fireEvent.keyDown(done, { key: "Tab" });
    expect(screen.getByRole("button", { name: "turnReview.close" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(info).toHaveFocus());
    fireEvent.click(screen.getByTestId("review-drawer-shade"));
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("1085px 并排不截获 Tab，切换抽屉或其他页签时即时恢复背景", async () => {
    const { first } = await openReview(1085);
    const main = screen.getByRole("main");
    expect(main).not.toHaveAttribute("inert");
    expect(screen.queryByTestId("review-drawer-shade")).toBeNull();
    first.focus();
    expect(fireEvent.keyDown(first, { key: "Tab", shiftKey: true })).toBe(true);
    viewport(1084);
    expect(main).toHaveAttribute("inert");
    viewport(1085);
    expect(main).not.toHaveAttribute("inert");
    viewport(480);
    fireEvent.click(screen.getByRole("tab", { name: "capsule.process" }));
    expect(main).not.toHaveAttribute("inert");
    expect(screen.queryByTestId("review-drawer-shade")).toBeNull();
    expect(screen.getByTestId("dock-drawer")).toHaveAttribute("data-state", "open");
  });
});
