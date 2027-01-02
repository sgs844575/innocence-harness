// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DataRootMigrationApi, DataRootPreview, DataRootResult } from "../../../../../shared/dataRootMigration";
import { createT } from "../../../lib/i18n";
import { useDataRootMigration } from "./useDataRootMigration";

const ticket = { ok: true, existing: true, current: "/one", target: "/other/.innocence", additional: 1, token: "first" } as const;
function setup() {
  let started!: (token: string) => void;
  const client = {
    pickDirectory: vi.fn(async () => "/other"),
    previewDataRoot: vi.fn<DataRootMigrationApi["previewDataRoot"]>(async () => ticket),
    setDataRoot: vi.fn<DataRootMigrationApi["setDataRoot"]>(async () => ({ ok: true })),
    cancelDataRootPreview: vi.fn(async () => undefined),
    onDataRootCopying: (callback: (token: string) => void) => { started = callback; return vi.fn(); },
  };
  function Root() {
    const migration = useDataRootMigration(client, "/one", createT("zh-CN"));
    return <><button onClick={migration.pick}>打开</button>{migration.dialog}</>;
  }
  render(<Root />);
  const pick = () => {
    const button = screen.getByText("打开");
    button.focus();
    fireEvent.click(button);
  };
  return { client, pick, started };
}
afterEach(cleanup);

it("requires explicit confirmation for existing data and returns focus after cancel", async () => {
  const { client, pick } = setup();
  pick();
  expect(await screen.findByText("目标目录另有 1 个会话")).toBeVisible();
  expect(screen.getByText(ticket.target)).toBeVisible();
  expect(screen.getByText(/同名设置以当前目录为准/)).toBeVisible();
  expect(screen.getByText("取消")).toHaveFocus();
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.getByText("打开")).toHaveFocus());
  expect(client.setDataRoot).not.toHaveBeenCalled();
  expect(client.cancelDataRootPreview).toHaveBeenCalledOnce();
});

it("ignores late inspection and uses the existing automatic path only for a verified empty destination", async () => {
  const { client, pick } = setup();
  let resolve!: (value: DataRootPreview) => void;
  client.previewDataRoot.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  pick();
  fireEvent.click(await screen.findByText("取消"));
  await act(async () => resolve({ ...ticket, existing: false, additional: 0 }));
  expect(client.setDataRoot).not.toHaveBeenCalled();
  client.previewDataRoot.mockResolvedValue({ ...ticket, existing: false, additional: 0 });
  pick();
  expect(await screen.findByText("数据目录已切换")).toBeVisible();
  expect(client.setDataRoot).toHaveBeenCalledExactlyOnceWith("/other", ticket.token);
});

it("rechecks stale identities and preserves a known zero separately from an unknown count", async () => {
  const { client, pick } = setup();
  client.setDataRoot.mockResolvedValueOnce({ ok: false, error: "changed" });
  pick();
  fireEvent.click(await screen.findByText("保留并迁移"));
  expect(await screen.findByRole("alert")).toHaveTextContent("目标目录或独有会话已变化");
  client.previewDataRoot.mockResolvedValueOnce({ ok: false, error: "unknown", current: "/one", target: ticket.target });
  fireEvent.click(screen.getByText("重新核对"));
  await screen.findByText(/无法核实目标中的会话记录/);
  expect(screen.queryByText("保留并迁移")).toBeNull();
  client.previewDataRoot.mockResolvedValue({ ...ticket, additional: 0, token: "again" });
  fireEvent.click(screen.getByText("重新核对"));
  await screen.findByText("没有仅存在于目标目录的会话");
  expect(screen.getByText(/同名设置以当前目录为准/)).toBeVisible();
  expect(screen.queryByText(/重启后，它们可能/)).toBeNull();
  expect(client.setDataRoot).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText("保留并迁移"));
  expect(client.setDataRoot).toHaveBeenLastCalledWith("/other", "again");
});

it("prevents double submission, ignores stale progress and stops on an ambiguous pointer", async () => {
  const { client, pick, started } = setup();
  let finish!: (value: DataRootResult) => void;
  client.setDataRoot.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  pick();
  const button = await screen.findByText("保留并迁移");
  fireEvent.click(button);
  fireEvent.click(button);
  fireEvent.keyDown(document, { key: "Escape" });
  act(() => started("old"));
  expect(screen.getByRole("status")).toHaveTextContent("正在重新核对目录");
  act(() => started(ticket.token));
  expect(screen.getByRole("status")).toHaveTextContent("正在复制资料");
  await act(async () => finish({ ok: false, error: "unclear" }));
  expect(screen.getByText("无法确认是否切换成功")).toBeVisible();
  expect(screen.queryByText("重新核对")).toBeNull();
  expect(client.setDataRoot).toHaveBeenCalledOnce();
});
