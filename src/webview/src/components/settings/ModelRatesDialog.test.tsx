// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo } from "../../../../shared/ipc";
import { ModelRatesDialog } from "./ModelRatesDialog";

afterEach(cleanup);

const t = (key: string) => key;
const noopSave = async (): Promise<void> => {};
const LONG_ID = `model-${"long-identifier-".repeat(14)}end`;
const model: ModelInfo = {
  id: LONG_ID,
  name: LONG_ID,
  source: "manual",
  priceInput: 4,
  priceCachedInput: 1,
  priceOutput: 10,
};

function renderDialog(extra: Partial<Parameters<typeof ModelRatesDialog>[0]> = {}) {
  return render(<ModelRatesDialog t={t} model={model} onSave={noopSave} onClose={() => {}} {...extra} />);
}

function rateInputs(): HTMLInputElement[] {
  return [
    screen.getByLabelText("settings.models.rates.input"),
    screen.getByLabelText("settings.models.rates.cached"),
    screen.getByLabelText("settings.models.rates.output"),
  ] as HTMLInputElement[];
}

describe("ModelRatesDialog", () => {
  it("显示实际模态、完整长模型 ID 与每百万 token 的三个单价", () => {
    renderDialog();
    const dialog = screen.getByRole("dialog", { name: "settings.models.rates.title" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveTextContent(LONG_ID);
    expect(screen.getByText("settings.models.rates.unit")).toBeInTheDocument();
    expect(rateInputs().map((input) => input.value)).toEqual(["4", "1", "10"]);
    expect(rateInputs()[0]).toHaveFocus();
  });

  it("未设置单价显示空值与占位，显式零价保持为 0", () => {
    renderDialog({ model: { id: "zero", name: "Zero", source: "manual", priceCachedInput: 0 } });
    const inputs = rateInputs();
    expect((inputs[0] as HTMLInputElement).value).toBe("");
    expect((inputs[1] as HTMLInputElement).value).toBe("0");
    expect((inputs[2] as HTMLInputElement).value).toBe("");
    expect(inputs[0]).toHaveAttribute("placeholder", "settings.models.rates.unset");
    expect(inputs[1]).toHaveAttribute("placeholder", "settings.models.rates.unset");
    expect(inputs[2]).toHaveAttribute("placeholder", "settings.models.rates.unset");
  });

  it("保存有限非负单价，包含显式 0", async () => {
    const onSave = vi.fn(async () => {});
    renderDialog({ onSave });
    const inputs = rateInputs();
    fireEvent.change(inputs[0]!, { target: { value: " 0 " } });
    fireEvent.change(inputs[1]!, { target: { value: ".5" } });
    fireEvent.change(inputs[2]!, { target: { value: "1e2" } });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.save" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledExactlyOnceWith({
      priceInput: 0,
      priceCachedInput: 0.5,
      priceOutput: 100,
    }));
  });

  it("空白单价作为未设置省略，不冒充零价", async () => {
    const onSave = vi.fn(async () => {});
    renderDialog({ onSave });
    const inputs = rateInputs();
    fireEvent.change(inputs[0]!, { target: { value: "   " } });
    fireEvent.change(inputs[1]!, { target: { value: "" } });
    fireEvent.change(inputs[2]!, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.save" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledExactlyOnceWith({ priceOutput: 0 }));
  });

  it.each(["-1", "NaN", "Infinity", "1e999", "0x10", "1,5", "abc"])("非法单价 %s 阻止保存并标记错误字段", (value) => {
    const onSave = vi.fn(async () => {});
    renderDialog({ onSave });
    const input = rateInputs()[0]!;
    fireEvent.change(input, { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.save" }));

    expect(screen.getByRole("alert")).toHaveTextContent("settings.models.rates.invalid");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveFocus();
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "2" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input).toHaveAttribute("aria-invalid", "false");
  });

  it("清除单价清空三个字段，保存时全部作为未设置", async () => {
    const onSave = vi.fn(async () => {});
    renderDialog({ onSave });
    fireEvent.click(screen.getByRole("button", { name: "settings.models.rates.clear" }));
    expect(rateInputs().map((input) => input.value)).toEqual(["", "", ""]);
    fireEvent.click(screen.getByRole("button", { name: "settings.models.save" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledExactlyOnceWith({}));
  });

  it("Esc 关闭实际模态并把焦点还给精确触发按钮", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open rates</button>
          {open && <ModelRatesDialog t={t} model={model} onSave={noopSave} onClose={() => setOpen(false)} />}
        </>
      );
    }
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Open rates" });
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole("dialog", { name: "settings.models.rates.title" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "settings.models.rates.title" })).toBeNull());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("保存期间阻止重复提交，失败保留表单与错误且可重试", async () => {
    let reject!: (reason?: unknown) => void;
    const onSave = vi.fn(() => new Promise<void>((_resolve, rej) => { reject = rej; }));
    renderDialog({ onSave });
    const save = screen.getByRole("button", { name: "settings.models.save" });
    fireEvent.click(save);
    expect(save).toBeDisabled();
    expect(screen.getByRole("button", { name: "settings.models.rates.clear" })).toBeDisabled();
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledTimes(1);

    await act(async () => reject(new Error("secret=do-not-show")));
    expect(screen.getByRole("alert")).toHaveTextContent("settings.models.rates.saveFailed");
    expect(screen.getByRole("alert")).not.toHaveTextContent("do-not-show");
    expect(save).toBeEnabled();
    expect(rateInputs()[0]).toHaveValue("4");
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledTimes(2);
  });
});
