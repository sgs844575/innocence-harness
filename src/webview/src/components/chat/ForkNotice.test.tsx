// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createT } from "../../lib/i18n";
import { ForkNotice } from "./ForkNotice";

afterEach(cleanup);

describe("ForkNotice", () => {
  it("announces results in the active language without moving the current selection", () => {
    const content = (key: string, id: number) => <>
      <textarea defaultValue="draft in another chat" />
      <ForkNotice t={createT("en-US")} notice={{ key, id }} />
    </>;
    const view = render(content("chat.fork.created", 1));
    expect(screen.getByRole("status")).toHaveTextContent("New chat created · original unchanged");
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    input.focus();
    input.setSelectionRange(1, 4);
    view.rerender(content("chat.fork.createdElsewhere", 2));
    expect(screen.getByRole("status")).toHaveTextContent("New chat added to the sidebar · current chat unchanged");
    view.rerender(content("chat.fork.failed", 3));
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t create fork");
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 4]);
    view.rerender(<ForkNotice t={createT("zh-CN")} notice={null} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
