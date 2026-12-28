// 设置：装载 + 补丁提交（main 合并最新已提交设置，返回投影）。
import { useCallback, useEffect, useRef, useState } from "react";
import type { HarnessSettings } from "../../../shared/ipc";
import type { HarnessSettingsPatch } from "../../../shared/settingsPatch";
import { api, hasBridge } from "../lib/ipc";

type SettingsSnapshot =
  | { readState: "loading" | "failed" | "unsupported"; settings: null }
  | { readState: "ready"; settings: HarnessSettings };

export type SettingsController = SettingsSnapshot & {
  retryRead: () => void;
  saveApiKey: (profileId: string, apiKey: string) => Promise<void>;
  patch: (patch: HarnessSettingsPatch) => Promise<void>;
};

export function useSettings(): SettingsController {
  const [snapshot, setSnapshot] = useState<SettingsSnapshot>({ readState: "loading", settings: null });
  const read = useRef<"idle" | "pending" | "settled">("idle");
  const issued = useRef(0);
  const accepted = useRef(0);

  // 宿主按提交顺序返回完整快照。只用成功回执推进版本，后一次写入失败不应抹掉前一次成功。
  const accept = useCallback((request: number, settings: HarnessSettings) => {
    if (request < accepted.current) return;
    if (!Array.isArray(settings?.profiles)) throw new Error("Invalid settings snapshot");
    accepted.current = request;
    setSnapshot({ readState: "ready", settings });
  }, []);

  const retryRead = useCallback(() => {
    if (read.current === "pending" || accepted.current) return;
    if (!hasBridge() || typeof api.getHarnessSettings !== "function") {
      read.current = "settled";
      setSnapshot({ readState: "unsupported", settings: null });
      return;
    }
    read.current = "pending";
    const request = ++issued.current;
    setSnapshot({ readState: "loading", settings: null });
    void (async () => {
      try {
        accept(request, await api.getHarnessSettings());
      } catch {
        if (!accepted.current) setSnapshot({ readState: "failed", settings: null });
      } finally {
        read.current = "settled";
      }
    })();
  }, [accept]);

  useEffect(() => {
    if (read.current === "idle") retryRead();
  }, [retryRead]);

  const patch = useCallback(async (next: HarnessSettingsPatch) => {
    const request = ++issued.current;
    accept(request, await api.setHarnessSettings(next));
  }, [accept]);

  const saveApiKey = useCallback(async (profileId: string, apiKey: string) => {
    const request = ++issued.current;
    accept(request, await api.setProviderApiKey(profileId, apiKey));
  }, [accept]);

  return { ...snapshot, retryRead, patch, saveApiKey };
}
