// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useSettings } from "./useSettings";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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
