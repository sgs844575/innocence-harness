// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationApi, AutomationDefinition } from "../../../shared/automationIpc";
import { createT } from "../lib/i18n";
import { AutomationView } from "./AutomationView";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const daily: AutomationDefinition = {
  id: "daily", name: "Daily checks", enabled: true, targetSessionId: "session", createdAt: 1, updatedAt: 1,
  candidate: {
    trigger: { kind: "schedule", expression: "09:00" },
    actions: [{ kind: "review", command: "Review changes" }], constraints: [], reviewSummary: "Check builds",
  },
};
const weekly = { ...daily, id: "weekly", name: "Weekly summary", enabled: false };
const privateError = new Error("private storage details");

function setup(items = [daily]) {
  const bridge = {
    listAutomations: vi.fn<AutomationApi["listAutomations"]>().mockResolvedValue(items),
    listSessions: vi.fn().mockResolvedValue([{ id: "session", title: "Daily", createdAt: 1, updatedAt: 1, messageCount: 0 }]),
    updateAutomation: vi.fn<AutomationApi["updateAutomation"]>(),
    deleteAutomation: vi.fn<AutomationApi["deleteAutomation"]>().mockResolvedValue(true),
  };
  vi.stubGlobal("innocencecode", bridge);
  return bridge;
}

describe("AutomationView", () => {
  it("distinguishes loading and load failure from a confirmed empty list and retries", async () => {
    const bridge = setup([]);
    bridge.listAutomations.mockRejectedValueOnce(privateError);
    render(<AutomationView t={createT("zh-CN")} onBack={vi.fn()} />);
    expect(screen.queryByText("暂无自动化任务")).toBeNull();
    expect(await screen.findByRole("alert")).toHaveTextContent("未能加载自动化任务，请重试。");
    expect(screen.queryByText("暂无自动化任务")).toBeNull();
    expect(document.body).not.toHaveTextContent(privateError.message);
    const retry = screen.getByRole("button", { name: "重试" });
    retry.focus();
    fireEvent.click(retry);
    expect(await screen.findByText("暂无自动化任务")).toBeVisible();
    expect(screen.getAllByRole("button", { name: "新建自动化" })[0]).toHaveFocus();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(bridge.listAutomations).toHaveBeenCalledTimes(2);
  });

  it.each(["rejection", "false"])("retains the row after delete returns %s and allows retry", async (failure) => {
    const bridge = setup();
    if (failure === "rejection") bridge.deleteAutomation.mockRejectedValueOnce(privateError);
    else bridge.deleteAutomation.mockResolvedValueOnce(false);
    render(<AutomationView t={createT("zh-CN")} onBack={vi.fn()} />);
    const row = within(await screen.findByRole("listitem"));
    const remove = row.getByRole("button", { name: "删除 · Daily checks" });
    fireEvent.click(remove);
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("button", { name: "取消" })).toHaveFocus();
    expect(bridge.deleteAutomation).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "删除" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("未能删除任务，原任务已保留。请重试。");
    expect(document.body).not.toHaveTextContent(privateError.message);
    expect(row.getByRole("switch", { hidden: true })).toBeChecked();
    expect(remove).toBeEnabled();
    fireEvent.click(dialog.getByRole("button", { name: "删除" }));
    expect(await screen.findByText("暂无自动化任务")).toBeVisible();
    expect(bridge.deleteAutomation).toHaveBeenCalledWith(daily.id, daily.updatedAt, null);
    expect(bridge.listAutomations).toHaveBeenCalledTimes(2);
  });

  it("keeps a failed toggle unchanged and only replaces its row with the saved definition", async () => {
    const bridge = setup([daily, weekly]);
    let reject!: (error: Error) => void;
    bridge.updateAutomation
      .mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }))
      .mockResolvedValueOnce({ ...daily, name: "Saved checks", enabled: false });
    render(<AutomationView t={createT("en-US")} onBack={vi.fn()} />);
    const [row, other] = (await screen.findAllByRole("listitem")).map((node) => within(node));
    const toggle = row.getByRole("switch", { name: "Disable · Daily checks" });
    const remove = row.getByRole("button", { name: "Delete · Daily checks" });
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    expect(toggle).toBeDisabled();
    expect(remove).toBeDisabled();
    expect(row.getByRole("status")).toHaveTextContent("Saving…");
    expect(other.getByRole("switch")).toBeEnabled();
    fireEvent.click(remove);
    fireEvent.click(toggle);
    expect(bridge.deleteAutomation).not.toHaveBeenCalled();
    expect(bridge.updateAutomation).toHaveBeenCalledTimes(1);
    expect(bridge.updateAutomation).toHaveBeenCalledWith({
      op: "setEnabled", id: daily.id, enabled: false, expectedUpdatedAt: daily.updatedAt, expectedActiveRunId: null,
    });
    await act(async () => reject(privateError));
    expect(row.getByRole("alert")).toHaveTextContent("Could not update the status. The previous settings are still active. Try again.");
    expect(document.body).not.toHaveTextContent(privateError.message);
    expect(other.queryByRole("alert")).toBeNull();
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    fireEvent.click(toggle);
    expect(await row.findByRole("switch", { name: "Enable · Saved checks" })).not.toBeChecked();
    expect(row.queryByRole("alert")).toBeNull();
    expect(bridge.listAutomations).toHaveBeenCalledTimes(2);
  });

  it("applies independent results out of order without restoring a deleted row", async () => {
    const bridge = setup([daily, weekly]);
    let save!: (item: AutomationDefinition) => void;
    let remove!: (removed: boolean) => void;
    bridge.updateAutomation.mockImplementationOnce(() => new Promise((resolve) => { save = resolve; }));
    bridge.deleteAutomation.mockImplementationOnce(() => new Promise((resolve) => { remove = resolve; }));
    render(<AutomationView t={createT("en-US")} onBack={vi.fn()} />);
    const toggle = await screen.findByRole("switch", { name: "Disable · Daily checks" });
    fireEvent.click(toggle);
    const removeButton = screen.getByRole("button", { name: "Delete · Weekly summary" });
    const otherToggle = screen.getByRole("switch", { name: "Enable · Weekly summary" });
    fireEvent.click(removeButton);
    const dialog = screen.getByRole("dialog");
    const overlay = dialog.previousElementSibling!;
    expect(fireEvent.mouseDown(overlay)).toBe(false);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(fireEvent.mouseDown(overlay)).toBe(false);
    expect(dialog).toHaveFocus();
    expect(removeButton).toBeDisabled();
    expect(otherToggle).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Deleting…");
    await act(async () => remove(true));
    expect(screen.queryByText(weekly.name)).toBeNull();
    expect(toggle).toBeDisabled();
    await act(async () => save({ ...daily, enabled: false }));
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByText(weekly.name)).toBeNull();
    expect(bridge.listAutomations).toHaveBeenCalledTimes(1);
  });
});
