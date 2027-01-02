import { shortcutActions, typedShortcut, type ShortcutKeys } from "../../../shared/shortcuts";

const overlays = [
  '[role="dialog"]:not([data-shell-drawer="sidebar"])', '[role="alertdialog"]:not([data-request-id])',
  '[role="menu"][data-state="open"]', '[data-shortcut-dialog]', '[data-budget-dialog]',
  '[data-hook-clear]', '[data-pending-requests]', '[data-instruction-dialog]',
].join(",");

export function shortcutBlocked(search = false) {
  return Array.from(document.querySelectorAll(overlays)).some((element) =>
    !(search && element.hasAttribute("data-capsule-pop")) && !element.closest('details:not([open]), [hidden], [inert], [aria-hidden="true"], [data-state="closed"]'));
}

/** 在冒泡阶段处理，局部编辑、审批及终端的按键优先，不监听文字或组合输入内容。 */
export function shortcutAction(event: KeyboardEvent, keys: ShortcutKeys, command: boolean) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.getModifierState?.("AltGraph") ||
    !(event.ctrlKey || event.metaKey || event.altKey)) return;
  const target = event.target instanceof Element ? event.target : document.activeElement;
  if (target?.closest('[data-testid="dock-terminal-host"], [data-testid="terminal-panel"], [data-request-id], [data-testid="permission-card"], [data-shortcut-dialog]')) return;
  const key = typedShortcut(event, command);
  const action = shortcutActions.find((id) => !!keys[id] && keys[id] === key);
  if (!action) return;
  if (shortcutBlocked(action === "search")) { event.preventDefault(); return; }
  // 编辑器的快捷键仅在未被控件消费时生效。单独的 Alt 通常用于字符输入。
  if (target?.closest('input, textarea, [contenteditable="true"], [role="textbox"], [role="combobox"]') &&
    (target.closest('[role="listbox"], [role="menu"], [role="dialog"]') || !key.startsWith("Mod+"))) return;
  event.preventDefault();
  if (!event.repeat) return action;
}
