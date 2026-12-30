import { expect, it, vi } from "vitest";
import type { InstructionImportPreview, InstructionOutcome } from "../../../../../shared/workspaceInstructionsIpc";
import { deferred, proposal, setup, source } from "./fixtures.testHelpers";
import { createImportState } from "./importState";

async function open() {
  const api = setup();
  const finish = vi.fn();
  const state = createImportState(api, "view-1", finish);
  const close = state.connect();
  await vi.waitFor(() => expect(state.snapshot().files).toBeDefined());
  return { api, finish, state, close };
}

it("只把主机签发的来源编号用于预览，撤下失效时仍会取消迟到的票据", async () => {
  const { api, state, close, finish } = await open();
  const late = deferred<InstructionOutcome<InstructionImportPreview>>();
  api.previewInstructionImport.mockReturnValueOnce(late.promise);
  const work = state.choose(source);
  close();
  late.resolve({ ok: true, value: proposal });
  await work;
  expect(api.previewInstructionImport).toHaveBeenCalledExactlyOnceWith("view-1", "opaque-source");
  expect(api.decideInstructionImport).toHaveBeenCalledExactlyOnceWith("one-use", "cancel");
  expect(finish).not.toHaveBeenCalled();
});

it("重新选择和关闭各自取消未使用票据，离开后不重复提交", async () => {
  const { api, state, close } = await open();
  await state.choose(source);
  state.another();
  expect(api.decideInstructionImport).toHaveBeenCalledExactlyOnceWith("one-use", "cancel");
  api.previewInstructionImport.mockResolvedValueOnce({ ok: true, value: { ...proposal, ticket: "second" } });
  await state.choose(source);
  state.cancel();
  close();
  expect(api.decideInstructionImport.mock.calls).toEqual([["one-use", "cancel"], ["second", "cancel"]]);
});

it("正在提交的确认仅执行一次，迟到成功不影响其他会话", async () => {
  const { api, state, close, finish } = await open();
  const late = deferred<InstructionOutcome<null>>();
  api.decideInstructionImport.mockReturnValueOnce(late.promise);
  await state.choose(source);
  const work = state.confirm();
  await state.confirm();
  state.cancel();
  state.another();
  close();
  late.resolve({ ok: true, value: null });
  await work;
  expect(api.decideInstructionImport).toHaveBeenCalledExactlyOnceWith("one-use", "confirm");
  expect(finish).not.toHaveBeenCalled();
});

it("过期证据只允许退出并刷新，关闭不会自动写入", async () => {
  const { api, state, finish } = await open();
  await state.choose(source);
  api.decideInstructionImport.mockResolvedValueOnce({ ok: false, reason: "expired" });
  await state.confirm();
  await state.confirm();
  await state.recheck();
  expect(api.previewInstructionImport).toHaveBeenCalledTimes(1);
  state.cancel();
  expect(finish).toHaveBeenCalledExactlyOnceWith({ refresh: true });
  expect(api.decideInstructionImport).toHaveBeenCalledExactlyOnceWith("one-use", "confirm");
});

it("重核仍需原预览和来源身份，不能确认旧票据或重放确认", async () => {
  const { api, state } = await open();
  await state.choose(source);
  api.decideInstructionImport.mockResolvedValueOnce({ ok: false, reason: "targetChanged" });
  await state.confirm();
  await state.confirm();
  await state.recheck();
  await state.confirm();
  expect(api.previewInstructionImport.mock.calls).toEqual([["view-1", source.id], ["view-1", source.id]]);
  expect(api.decideInstructionImport).toHaveBeenCalledExactlyOnceWith("one-use", "confirm");
  expect(state.snapshot().error).toBeDefined();
});

it("首次枚举时目标已变化，废弃原预览以重新读取，不能拿失效列表反复发起重试", async () => {
  const api = setup();
  const finish = vi.fn();
  api.instructionSources.mockResolvedValueOnce({ ok: false, reason: "targetChanged" });
  const state = createImportState(api, "old", finish);
  state.connect();
  await vi.waitFor(() => expect(state.snapshot().error).toBe("expired"));
  state.reload();
  expect(api.instructionSources).toHaveBeenCalledTimes(1);
  state.cancel();
  expect(finish).toHaveBeenCalledExactlyOnceWith({ refresh: true });
});

it("主机可见上限的 4096 行，含额外分隔换行和完整上下文，都可核对", async () => {
  const { api, state } = await open();
  const long = {
    ...proposal, context: [{ text: "x".repeat(262142), ending: "CRLF" as const }],
    additions: Array.from({ length: 4096 }, (_, i) => ({ text: "y".repeat(i ? 63 : 65), ending: "LF" as const })),
    addedBytes: 262146, includedBytes: 0, truncated: 262146,
  };
  api.previewInstructionImport.mockResolvedValueOnce({ ok: true, value: long });
  await state.choose(source);
  expect(state.snapshot().proposal).toEqual(long);
  expect(api.decideInstructionImport).not.toHaveBeenCalled();
});
