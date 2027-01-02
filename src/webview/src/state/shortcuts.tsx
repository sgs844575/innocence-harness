import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  defaultKeys, shortcutLabel, validateShortcuts,
  type ShortcutAction, type ShortcutApi, type ShortcutKeys,
} from "../../../shared/shortcuts";

interface ShortcutState {
  keys: ShortcutKeys;
  command: boolean;
  ready: boolean;
  failed: boolean;
  retry(): void;
  save(next: ShortcutKeys): Promise<void>;
  label(action: ShortcutAction): string;
}

const fallback: ShortcutState = {
  keys: defaultKeys, command: false, ready: true, failed: false,
  label: (action) => shortcutLabel(defaultKeys[action], false),
  async save() { throw new Error("Shortcuts unavailable"); },
  retry() {},
};
export const ShortcutContext = createContext(fallback);
export const useShortcuts = () => useContext(ShortcutContext);

/** 整个窗口只订阅一份已提交的配置。录入中的候选键只保留在设置弹窗里。 */
export function useShortcutPreferences(client: ShortcutApi | undefined, platform?: string): ShortcutState {
  const [keys, setKeys] = useState<ShortcutKeys>(defaultKeys);
  const [phase, setPhase] = useState<"loading" | "ready" | "failed">(client ? "loading" : "ready");
  const [revision, refresh] = useState(0);
  const writing = useRef(false);
  const command = platform === undefined ? /^Mac/.test(navigator.platform) : platform === "darwin";
  useEffect(() => {
    if (!client) return;
    let active = true;
    setPhase("loading");
    void client.getShortcuts().then((value) => {
      if (!active) return;
      setKeys(validateShortcuts(value, command));
      setPhase("ready");
    }).catch(() => { if (active) setPhase("failed"); });
    return () => { active = false; };
  }, [client, command, revision]);
  const save = useCallback(async (next: ShortcutKeys) => {
    if (!client || phase !== "ready" || writing.current) throw new Error("Shortcuts unavailable");
    writing.current = true;
    try {
      const committed = await client.saveShortcuts(validateShortcuts(next, command));
      setKeys(validateShortcuts(committed, command));
    } finally { writing.current = false; }
  }, [client, command, phase]);
  return useMemo(() => ({
    keys, command, ready: phase === "ready", failed: phase === "failed", save,
    retry: () => refresh((value) => value + 1),
    label: (action: ShortcutAction) => shortcutLabel(keys[action], command),
  }), [keys, command, phase, save]);
}
