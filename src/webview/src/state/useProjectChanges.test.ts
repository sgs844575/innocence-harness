// @vitest-environment jsdom
// 项目增删数缓存：同根去重、最多两个在途、失败静默，迟到响应不得写回已移除的根。
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProjectChanges } from "./useProjectChanges";

interface Stats {
  additions: number;
  deletions: number;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("useProjectChanges", () => {
  it("同一根集合换引用不重取，tick 变化才刷新缓存", async () => {
    const load = vi.fn()
      .mockResolvedValueOnce({ additions: 2, deletions: 1 })
      .mockResolvedValueOnce({ additions: 3, deletions: 4 });
    const { result, rerender } = renderHook(
      ({ roots, tick }) => useProjectChanges(roots, tick, load),
      { initialProps: { roots: ["a"], tick: 0 } },
    );

    await waitFor(() => expect(result.current.a).toEqual({ additions: 2, deletions: 1 }));
    rerender({ roots: ["a"], tick: 0 });
    expect(load).toHaveBeenCalledTimes(1);

    rerender({ roots: ["a"], tick: 1 });
    await waitFor(() => expect(result.current.a).toEqual({ additions: 3, deletions: 4 }));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("根集合变化只取新根，移除的根从返回值中剪掉", async () => {
    const load = vi.fn(async (root: string) => ({ additions: root === "a" ? 1 : 2, deletions: 0 }));
    const { result, rerender } = renderHook(
      ({ roots }) => useProjectChanges(roots, 0, load),
      { initialProps: { roots: ["a"] } },
    );

    await waitFor(() => expect(result.current.a).toEqual({ additions: 1, deletions: 0 }));
    rerender({ roots: ["a", "b"] });
    await waitFor(() => expect(result.current.b).toEqual({ additions: 2, deletions: 0 }));
    expect(load.mock.calls.map(([root]) => root)).toEqual(["a", "b"]);

    rerender({ roots: ["b"] });
    await waitFor(() => expect(result.current).not.toHaveProperty("a"));
    expect(result.current.b).toEqual({ additions: 2, deletions: 0 });
  });

  it("同根在途时重复触发不发起第二请求", async () => {
    const pending = deferred<Stats>();
    const load = vi.fn(() => pending.promise);
    const { result, rerender } = renderHook(
      ({ tick }) => useProjectChanges(["a"], tick, load),
      { initialProps: { tick: 0 } },
    );

    await waitFor(() => expect(load).toHaveBeenCalledOnce());
    rerender({ tick: 1 });
    expect(load).toHaveBeenCalledOnce();

    await act(async () => pending.resolve({ additions: 5, deletions: 6 }));
    await waitFor(() => expect(result.current.a).toEqual({ additions: 5, deletions: 6 }));
  });

  it("并发上限为 2，前一个完成后才启动队列中的第三个根", async () => {
    const requests = new Map<string, ReturnType<typeof deferred<Stats>>>();
    let active = 0;
    let maxActive = 0;
    const load = vi.fn((root: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const request = deferred<Stats>();
      requests.set(root, request);
      return request.promise.finally(() => {
        active -= 1;
      });
    });
    const { result } = renderHook(() => useProjectChanges(["a", "b", "c"], 0, load));

    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(load.mock.calls.map(([root]) => root)).toEqual(["a", "b"]);
    expect(maxActive).toBe(2);

    await act(async () => requests.get("a")!.resolve({ additions: 1, deletions: 0 }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
    expect(load.mock.calls.map(([root]) => root)).toEqual(["a", "b", "c"]);
    expect(maxActive).toBe(2);

    await act(async () => {
      requests.get("b")!.resolve({ additions: 2, deletions: 0 });
      requests.get("c")!.resolve({ additions: 3, deletions: 0 });
    });
    await waitFor(() => expect(result.current.c).toEqual({ additions: 3, deletions: 0 }));
  });

  it("reject 与 null 都静默落空，同一轮不重试，下一轮可重取", async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new Error("git unavailable"))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ additions: 7, deletions: 1 })
      .mockResolvedValueOnce({ additions: 8, deletions: 2 });
    const { result, rerender } = renderHook(
      ({ roots, tick }) => useProjectChanges(roots, tick, load),
      { initialProps: { roots: ["a", "b"], tick: 0 } },
    );

    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(result.current.a).toBeUndefined();
      expect(result.current.b).toBeUndefined();
    });
    rerender({ roots: ["a", "b"], tick: 0 });
    expect(load).toHaveBeenCalledTimes(2);

    rerender({ roots: ["a", "b"], tick: 1 });
    await waitFor(() => {
      expect(result.current.a).toEqual({ additions: 7, deletions: 1 });
      expect(result.current.b).toEqual({ additions: 8, deletions: 2 });
    });
    expect(load).toHaveBeenCalledTimes(4);
  });

  it("根被移除后，迟到的旧响应不会重新写回缓存", async () => {
    const oldRoot = deferred<Stats>();
    const load = vi.fn((root: string) =>
      root === "a" ? oldRoot.promise : Promise.resolve({ additions: 2, deletions: 0 }),
    );
    const { result, rerender } = renderHook(
      ({ roots }) => useProjectChanges(roots, 0, load),
      { initialProps: { roots: ["a"] } },
    );

    await waitFor(() => expect(load).toHaveBeenCalledWith("a"));
    rerender({ roots: ["b"] });
    await waitFor(() => expect(result.current.b).toEqual({ additions: 2, deletions: 0 }));

    await act(async () => oldRoot.resolve({ additions: 99, deletions: 99 }));
    expect(result.current).not.toHaveProperty("a");
  });
});
