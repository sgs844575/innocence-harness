export const defaultKeys = {
  newTask: "Mod+N", search: "Mod+K", openFolder: "Mod+O", terminal: "", branch: "", pending: "",
};
export type ShortcutAction = keyof typeof defaultKeys;
export type ShortcutKeys = Record<ShortcutAction, string>;
export const shortcutActions = Object.keys(defaultKeys) as ShortcutAction[];

export const ShortcutChannels = { getShortcuts: "shortcuts:get", saveShortcuts: "shortcuts:save" } as const;
export interface ShortcutApi {
  getShortcuts(): Promise<ShortcutKeys>;
  saveShortcuts(value: ShortcutKeys): Promise<ShortcutKeys>;
}

const fixed: Readonly<Record<string, string>> = {
  "Mod+C": "copy", "Mod+X": "cut", "Mod+V": "paste", "Mod+Z": "undo", "Mod+Y": "redo",
  "Mod+Shift+Z": "redo", "Mod+A": "selectAll", "Mod+R": "reload", "Mod+Shift+R": "forceReload",
  "Mod+S": "saveDraft", "Mod+Enter": "localSubmit", "Mod+W": "exit", "Mod+O": "openFolder",
  "Mod+0": "zoom", "Mod+Minus": "zoom", "Mod+Equal": "zoom", "Alt+F4": "exit",
  "Mod+Shift+V": "paste", "Mod+Shift+Equal": "zoom",
};
export interface ShortcutInput {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** 使用平台主修饰键与固定键位，避免修饰键改变字符后录入和触发不一致。 */
export function typedShortcut(event: ShortcutInput, command: boolean): string {
  const parts: string[] = [];
  const { key, code } = event;
  if (event.ctrlKey || key === "Control") parts.push(command ? "Ctrl" : "Mod");
  if (event.metaKey || key === "Meta") parts.push(command ? "Mod" : "Meta");
  if (event.altKey || key === "Alt") parts.push("Alt");
  if (event.shiftKey || key === "Shift") parts.push("Shift");
  if (!["Control", "Meta", "Alt", "Shift", "AltGraph"].includes(key)) {
    const normalized = /^(?:Key[A-Z]|Digit\d)$/.test(code) ? code.slice(-1)
      : code === "Minus" || code === "Equal" ? code : key.length === 1 ? key.toUpperCase() : key;
    parts.push(normalized);
  }
  return parts.join("+");
}

export function shortcutLabel(binding: string, command: boolean): string {
  const labels: Record<string, string> = {
    Mod: command ? "Command" : "Ctrl", Alt: command ? "Option" : "Alt", Meta: "Command", Minus: "−", Equal: "=",
  };
  return binding.split("+").map((key) => labels[key] ?? key).join("+");
}

export interface ShortcutIssue {
  kind: "wrongPlatform" | "modOnly" | "modRequired" | "same" | "fixedConflict" | "invalid" | "conflict";
  other?: string;
}

export function shortcutIssue(action: ShortcutAction, value: string, keys: ShortcutKeys, command: boolean): ShortcutIssue | null {
  if (value === keys[action]) return { kind: "same" };
  if (!value) return defaultKeys[action] ? { kind: "invalid" } : null;
  const parts = value.split("+");
  if (parts.includes("Ctrl") || parts.includes("Meta")) return { kind: "wrongPlatform" };
  if (["Alt", "Mod", "Shift"].includes(parts.at(-1)!)) return { kind: "modOnly" };
  if (!parts.includes("Mod") && !parts.includes("Alt")) return { kind: "modRequired" };
  const reserved = fixed[value] ?? (command && value === "Mod+Q" ? "exit" : undefined);
  if (reserved) return { kind: "fixedConflict", other: reserved };
  if (!/^(?:Mod\+(?:Alt\+)?|Alt\+)(?:Shift\+)?(?:[A-Z0-9]|F[1-9]|F1[0-2])$/.test(value)) return { kind: "invalid" };
  if (command && ["Mod+H", "Mod+M", "Mod+Alt+H", "Mod+Alt+I"].includes(value)) return { kind: "invalid" };
  if (!command && value === "Mod+Shift+I") return { kind: "invalid" };
  const other = shortcutActions.find((name) => name !== action && keys[name] === value);
  return other ? { kind: "conflict", other } : null;
}

/** 宿主按整组检查，再一次写入。恢复单项也不能抢占已改给其他动作的默认组合。 */
export function validateShortcuts(value: unknown, command: boolean): ShortcutKeys {
  const invalid = () => new Error("Invalid keyboard shortcuts");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const src = value as ShortcutKeys;
  if (src.openFolder !== defaultKeys.openFolder || Object.keys(src).length !== shortcutActions.length) throw invalid();
  const next = { ...defaultKeys };
  for (const action of shortcutActions) {
    const binding = src[action];
    if (!Object.hasOwn(src, action) || typeof binding !== "string" || binding.length > 24) throw invalid();
    if (action !== "openFolder" && shortcutIssue(action, binding, { ...src, [action]: "-" }, command)) throw invalid();
    next[action] = binding;
  }
  return next;
}
