// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useSettings } from "./useSettings";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { resolve, reject, promise };
}

it("设置首读和重试分别只发送一次，失败不暴露异常，确认空列表也算成功", async () => {
  const first = pending<unknown>();
  const second = pending<unknown>();
  const getHarnessSettings = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  vi.stubGlobal("innocencecode", { getHarnessSettings });
  const { result } = renderHook(() => useSettings(), { wrapper: StrictMode });
  expect(result.current.readState).toBe("loading");
  expect(result.current.settings).toBeNull();
  await act(async () => first.reject(new Error("sensitive-marker")));
  expect(result.current.readState).toBe("failed");
  expect(JSON.stringify(result.current)).not.toContain("sensitive-marker");
  expect(getHarnessSettings).toHaveBeenCalledTimes(1);
  const retry = result.current.retryRead;
  act(() => { retry(); retry(); });
  expect(result.current.readState).toBe("loading");
  await act(async () => second.resolve({ profiles: [] }));
  expect(result.current.readState).toBe("ready");
  expect(result.current.settings).toEqual({ profiles: [] });
  act(retry);
  expect(getHarnessSettings).toHaveBeenCalledTimes(2);
});

it("不支持读取时不发请求，同步异常和不完整的回执允许再次重试", async () => {
  vi.stubGlobal("innocencecode", undefined);
  const missing = renderHook(() => useSettings());
  expect(missing.result.current.readState).toBe("unsupported");
  missing.unmount();
  const getHarnessSettings = vi.fn()
    .mockImplementationOnce(() => { throw new Error("fixture"); })
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ profiles: [] });
  vi.stubGlobal("innocencecode", { getHarnessSettings });
  const { result } = renderHook(() => useSettings(), { wrapper: StrictMode });
  await waitFor(() => expect(result.current.readState).toBe("failed"));
  expect(getHarnessSettings).toHaveBeenCalledOnce();
  await act(async () => result.current.retryRead());
  expect(result.current.readState).toBe("failed");
  expect(result.current.settings).toBeNull();
  await act(async () => result.current.retryRead());
  expect(result.current.readState).toBe("ready");
});

it.each(["ok", "error"])("较晚返回的首读 %s 和旧写入都不能覆盖最新确认的设置", async (outcome) => {
  const read = pending<unknown>();
  const patch = pending<unknown>();
  const latest = { profiles: [{ id: "p", apiKey: "confirmed" }] };
  vi.stubGlobal("innocencecode", {
    getHarnessSettings: () => read.promise,
    setHarnessSettings: () => patch.promise,
    setProviderApiKey: vi.fn().mockResolvedValue(latest),
  });
  const { result } = renderHook(() => useSettings());
  const mutation = result.current.patch({ uiFontSize: 15 });
  await act(() => result.current.saveApiKey("p", "confirmed"));
  await act(async () => {
    if (outcome === "error") read.reject(new Error("read failed"));
    else read.resolve({ profiles: [] });
    patch.resolve({ profiles: [], uiFontSize: 15 });
    await mutation;
  });
  expect(result.current.readState).toBe("ready");
  expect(result.current.settings).toEqual(latest);
});

it("较新的写入失败时仍接纳较早的成功回执", async () => {
  const first = pending<unknown>();
  const committed = { profiles: [], uiFontSize: 16 };
  vi.stubGlobal("innocencecode", {
    getHarnessSettings: vi.fn().mockResolvedValue({ profiles: [] }),
    setHarnessSettings: vi.fn().mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error("failed")),
  });
  const { result } = renderHook(() => useSettings());
  await waitFor(() => expect(result.current.readState).toBe("ready"));
  const patch = result.current.patch({ uiFontSize: 16 });
  await expect(result.current.patch({ uiFontSize: 17 })).rejects.toThrow();
  await act(async () => { first.resolve(committed); await patch; });
  expect(result.current.settings).toEqual(committed);
});

it("采用宿主确认的密钥设置，不再提交空补丁，失败时保留已确认配置", async () => {
  const original = { profiles: [{ id: "p", apiKey: "old" }] };
  const committed = { profiles: [{ id: "p", apiKey: "new" }] };
  const bridge = {
    getHarnessSettings: vi.fn().mockResolvedValue(original),
    setProviderApiKey: vi.fn().mockResolvedValueOnce(committed).mockRejectedValueOnce(new Error("failed")),
    setHarnessSettings: vi.fn(),
  };
  vi.stubGlobal("innocencecode", bridge);
  const { result } = renderHook(() => useSettings());
  await waitFor(() => expect(result.current.settings).toEqual(original));
  await act(() => result.current.saveApiKey("p", "new"));
  expect(bridge.setProviderApiKey).toHaveBeenCalledWith("p", "new");
  expect(result.current.settings).toEqual(committed);
  await expect(result.current.saveApiKey("p", "rejected")).rejects.toThrow();
  expect(result.current.settings).toEqual(committed);
  expect(bridge.setHarnessSettings).not.toHaveBeenCalled();
});
