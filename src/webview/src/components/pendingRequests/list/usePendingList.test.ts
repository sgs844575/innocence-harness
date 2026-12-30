// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PendingRequestsApi, PendingRequestSnapshot } from "../../../../../shared/pendingRequestsIpc";
import { usePendingList } from "./usePendingList";

const card = { sessionId: "s", serial: 1, requestId: "r", kind: "permission", title: "Chat",
  surface: "chat", source: "main", archived: false } as const;
afterEach(cleanup);

function fixture() {
  const off = vi.fn();
  const reads: ((data: PendingRequestSnapshot) => void)[] = [];
  let push!: (version: number) => void;
  const client: PendingRequestsApi = {
    onPendingRequestsChanged: vi.fn(callback => { push = callback; return off; }),
    listPendingRequests: vi.fn(() => new Promise<PendingRequestSnapshot>(resolve => { reads.push(resolve); })),
    locatePendingRequest: vi.fn(),
  };
  return { client, off, send: (revision: number) => act(() => push(revision)),
    read: (index: number, data: PendingRequestSnapshot) => act(async () => reads[index]!(data)) };
}

it("初次先订阅，合并连续通知，不接受落后的快照或在卸载后重新拉取", async () => {
  const f = fixture();
  const { result, unmount } = renderHook(() => usePendingList(f.client));
  expect(f.client.onPendingRequestsChanged).toHaveBeenCalledBefore(vi.mocked(f.client.listPendingRequests));
  expect(result.current.phase).toBe("loading");
  f.send(2);
  f.send(3);
  f.send(3);
  expect(f.client.listPendingRequests).toHaveBeenCalledOnce();
  await f.read(0, { revision: 1, items: [card] });
  expect(result.current.snapshot.items).toEqual([]);
  expect(f.client.listPendingRequests).toHaveBeenCalledTimes(2);
  await f.read(1, { revision: 3, items: [card] });
  expect(result.current.phase).toBe("ready");
  f.send(3);
  f.send(2);
  expect(f.client.listPendingRequests).toHaveBeenCalledTimes(2);
  f.send(4);
  expect(result.current.snapshot.items).toEqual([card]);
  unmount();
  await f.read(2, { revision: 4, items: [] });
  f.send(5);
  expect(f.client.listPendingRequests).toHaveBeenCalledTimes(3);
  expect(f.off).toHaveBeenCalledOnce();
});

it("暂时失败保留上次已核实的列表，重试不复活旧卡，桥替换隔离迟到回执", async () => {
  const f = fixture();
  const g = fixture();
  const { result, rerender } = renderHook(usePendingList, { initialProps: f.client });
  await f.read(0, { revision: 2, items: [card] });
  vi.mocked(f.client.listPendingRequests).mockRejectedValueOnce(new Error("private"));
  await act(async () => result.current.refresh());
  expect(result.current.phase).toBe("failed");
  expect(result.current.snapshot.items).toEqual([card]);
  act(() => result.current.refresh());
  await f.read(1, { revision: 3, items: [] });
  expect(result.current.snapshot.items).toEqual([]);
  act(() => result.current.refresh());
  await f.read(2, { revision: 2, items: [card] });
  expect(result.current.snapshot.items).toEqual([]);
  act(() => result.current.refresh());
  rerender(g.client);
  await g.read(0, { revision: 0, items: [] });
  await f.read(3, { revision: 6, items: [card] });
  expect(f.off).toHaveBeenCalledOnce();
  expect(result.current.phase).toBe("ready");
  expect(result.current.snapshot).toEqual({ revision: 0, items: [] });
});

it("注册失败允许重新建立订阅，缺少桥时不提供清单", async () => {
  const f = fixture();
  vi.mocked(f.client.onPendingRequestsChanged).mockImplementationOnce(() => { throw new Error(); });
  const { result, rerender } = renderHook((p: { client?: PendingRequestsApi }) => usePendingList(p.client),
    { initialProps: { client: undefined } as { client?: PendingRequestsApi } });
  expect(result.current.phase).toBe("unavailable");
  rerender({ client: f.client });
  expect(result.current.phase).toBe("failed");
  expect(f.client.listPendingRequests).not.toHaveBeenCalled();
  act(() => result.current.refresh());
  await f.read(0, { revision: 1, items: [card] });
  expect(result.current.phase).toBe("ready");
  expect(f.client.onPendingRequestsChanged).toHaveBeenCalledTimes(2);
});
