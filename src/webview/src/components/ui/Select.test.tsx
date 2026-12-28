// @vitest-environment jsdom
import * as Dialog from "@radix-ui/react-dialog";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Select } from "./Select";

afterEach(cleanup);

function renderSelect(keyboardNavigation?: boolean) {
  const onChange = vi.fn();
  const onOpenChange = vi.fn();
  const options = ["one", "two", "three"].map((value) => ({ value, label: value }));
  render(
    <Dialog.Root defaultOpen>
      <Dialog.Content aria-describedby={undefined}>
        <Dialog.Title>outer</Dialog.Title>
        <Select ariaLabel="level" options={options} value="two" onChange={onChange}
          keyboardNavigation={keyboardNavigation} onOpenChange={onOpenChange} />
      </Dialog.Content>
    </Dialog.Root>,
  );
  return { onChange, onOpenChange, trigger: screen.getByRole("button", { name: "level" }) };
}

const key = (name: string) => fireEvent.keyDown(document.activeElement!, { key: name });

describe("Select 键盘导航", () => {
  it("开启后可用方向键打开，定位已选项、循环移动并回到触发器", async () => {
    const { onChange, onOpenChange, trigger } = renderSelect(true);
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const menu = within(screen.getByRole("dialog", { name: "" }));
    const [first, selected, last] = menu.getAllByRole("button");
    await waitFor(() => expect(selected).toHaveFocus());
    key("ArrowUp");
    expect(first).toHaveFocus();
    key("ArrowUp");
    expect(last).toHaveFocus();
    key("ArrowDown");
    expect(first).toHaveFocus();
    key("End");
    expect(last).toHaveFocus();
    key("Home");
    expect(first).toHaveFocus();
    fireEvent.click(first);
    expect(onChange).toHaveBeenCalledExactlyOnceWith("one");
    expect(onOpenChange.mock.calls).toEqual([[true], [false]]);
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it.each(["Escape", "Tab"])("%s 先关闭下拉列表，再回焦到仍然打开的对话框", async (value) => {
    const { trigger, onChange } = renderSelect(true);
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByRole("button", { name: "two" })).toHaveFocus());
    key(value);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "outer" })).toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(onChange).not.toHaveBeenCalled();
  });

  it("未开启时保持原有键盘行为", () => {
    const { trigger, onOpenChange } = renderSelect();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    const first = screen.getByRole("button", { name: "one" });
    expect(first).toHaveFocus();
    key("ArrowDown");
    expect(first).toHaveFocus();
  });
});
