// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { defaultKeys, type ShortcutApi, type ShortcutKeys } from "../../../../../shared/shortcuts";
import { createT } from "../../../lib/i18n";
import { ShortcutContext, useShortcutPreferences } from "../../../state/shortcuts";
import { KeyboardShortcutsPanel } from "./KeyboardShortcutsPanel";

afterEach(cleanup);

const getButton = (name: string) => screen.getByRole("button", { name });
const recorder = () => screen.getByRole("group", { name: "New shortcut" });
const searchButton = "Change shortcut for Search chats";
const start = (name: string = searchButton) => {
  const opener = getButton(name);
  opener.focus();
  fireEvent.click(opener);
  expect(recorder()).toHaveFocus();
  return opener;
};
const press = (key: string, options: KeyboardEventInit = {}) => fireEvent.keyDown(recorder(), { key, ...options });
const chord = () => press("p", { code: "KeyP", ctrlKey: true, shiftKey: true });

function Host({ api, command, lang }: { api: ShortcutApi; command: boolean; lang: string }) {
  const preferences = useShortcutPreferences(api, command ? "darwin" : "win32");
  return <ShortcutContext.Provider value={preferences}>
    <KeyboardShortcutsPanel t={createT(lang)} />
  </ShortcutContext.Provider>;
}

async function setup(keys: ShortcutKeys = defaultKeys, command = false, lang = "en-US") {
  const api = {
    getShortcuts: vi.fn(async () => keys),
    saveShortcuts: vi.fn(async (value: ShortcutKeys) => value),
  };
  render(<Host api={api} command={command} lang={lang} />);
  await screen.findByRole("list", { name: lang === "en-US" ? "Common actions" : "常用操作" });
  return api;
}

it("shows exactly five editable actions, three unassigned actions and the reserved folder key", async () => {
  await setup(defaultKeys, false, "zh-CN");
  expect(screen.getAllByRole("button", { name: /^更改/ })).toHaveLength(5);
  expect(screen.getAllByText("未设置")).toHaveLength(3);
  expect(screen.getByText("固定").closest("li")).toHaveTextContent("打开工作区");
  expect(screen.getByLabelText("Ctrl+O")).toBeVisible();
  expect(screen.getByLabelText("Ctrl+K")).toBeVisible();
  expect(screen.getByLabelText("Ctrl+N")).toBeVisible();
  expect(getButton("恢复全部默认")).toBeDisabled();
  fireEvent.click(getButton("更改“搜索会话”的快捷键"));
  const capture = screen.getByRole("group", { name: "新组合" });
  fireEvent.keyDown(capture, { key: "n", ctrlKey: true });
  expect(screen.getByRole("alert")).toHaveTextContent("与“新建任务”冲突");
  expect(screen.getByRole("dialog").textContent).not.toMatch(/shortcuts\.|\{name\}/);
});

it("does not display unverified defaults when loading fails and allows another read", async () => {
  const api = {
    getShortcuts: vi.fn(async () => ({ ...defaultKeys, search: "Mod+Shift+P" })).mockRejectedValueOnce(new Error("offline")),
    saveShortcuts: vi.fn(),
  };
  render(<Host api={api} command={false} lang="en-US" />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load shortcuts.");
  expect(screen.queryByText("Ctrl")).toBeNull();
  fireEvent.click(getButton("Retry"));
  expect(await screen.findByLabelText("Ctrl+Shift+P")).toBeVisible();
  expect(getButton("Change shortcut for New task")).toHaveFocus();
  expect(api.getShortcuts).toHaveBeenCalledTimes(2);
});

it("distinguishes platform, reserved, occupied, modifier, same and invalid input and cancels without saving", async () => {
  const api = await setup();
  const origin = start();
  const save = getButton("Save");
  const checks: [string, KeyboardEventInit, string][] = [
    ["Control", {}, "Add a letter"],
    ["p", {}, "Hold down Ctrl or Alt"],
    ["k", { ctrlKey: true }, "already in use for this action"],
    ["Enter", { ctrlKey: true }, "reserved for Submit in the current dialog"],
    ["n", { ctrlKey: true }, "Already used by New task"],
    ["o", { ctrlKey: true }, "reserved for Open workspace"],
    ["c", { ctrlKey: true }, "reserved for Copy"],
    ["k", { metaKey: true }, "Use Ctrl on this platform"],
    ["F13", { ctrlKey: true }, "used for navigation or typing"],
  ];
  for (const [key, modifiers, message] of checks) {
    press(key, modifiers);
    expect(screen.getByRole("dialog")).toHaveTextContent(message);
    expect(save).toBeDisabled();
  }
  press("Escape");
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(origin).toHaveFocus());
  expect(api.saveShortcuts).not.toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent("Canceled");
});

it("keeps Command and Option keycaps together and does not consume the candidate on Shift+Tab", async () => {
  await setup(defaultKeys, true);
  start();
  expect(within(screen.getByRole("dialog")).getByLabelText("Command+K")).toHaveTextContent("⌘ Command");
  press("F10", { altKey: true, shiftKey: true, metaKey: true });
  const value = "Command+Option+Shift+F10";
  expect(screen.getByLabelText(value).querySelectorAll("kbd")).toHaveLength(4);
  press("Shift", { shiftKey: true });
  press("Tab", { shiftKey: true });
  expect(screen.getByLabelText(value)).toBeVisible();
  expect(getButton("Save")).toBeEnabled();
  expect(screen.getByRole("status")).toHaveTextContent("Available.");
});

it("skips composing and repeated input, traps Tab and submits the current candidate once", async () => {
  const api = await setup();
  let resolve!: (keys: ShortcutKeys) => void;
  api.saveShortcuts.mockImplementation(() => new Promise(accept => { resolve = accept; }));
  const opener = start();
  press("n", { isComposing: true, ctrlKey: true });
  fireEvent.keyDown(recorder(), { key: "n", keyCode: 229, ctrlKey: true });
  press("AltGraph", { ctrlKey: true, altKey: true });
  press("p", { ctrlKey: true, repeat: true });
  press("Escape", { repeat: true });
  expect(getButton("Save")).toBeDisabled();
  expect(screen.getByText("Press your shortcut")).toBeVisible();
  chord();
  const save = getButton("Save");
  save.focus();
  fireEvent.keyDown(save, { key: "Tab" });
  expect(getButton("Close")).toHaveFocus();
  fireEvent.click(save);
  fireEvent.click(save, { detail: 2 });
  const dialog = screen.getByRole("dialog");
  expect(dialog).toHaveFocus();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(getButton("Saving…")).toBeDisabled();
  expect(getButton("Cancel")).toBeDisabled();
  const expected = { ...defaultKeys, search: "Mod+Shift+P" };
  expect(api.saveShortcuts).toHaveBeenCalledExactlyOnceWith(expected);
  await act(async () => resolve(expected));
  await waitFor(() => expect(opener).toHaveFocus());
  expect(screen.getByLabelText("Ctrl+Shift+P")).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("Shortcut updated for Search chats.");
});

it("preserves the active combination and the candidate after failure, then allows retry", async () => {
  const api = await setup();
  api.saveShortcuts.mockRejectedValueOnce(new Error("unavailable"));
  start();
  chord();
  fireEvent.click(getButton("Save"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t save");
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByLabelText("Ctrl+K")).toBeVisible();
  expect(dialog.getByLabelText("Ctrl+Shift+P")).toBeVisible();
  expect(getButton("Retry")).toHaveFocus();
  fireEvent.click(getButton("Retry"));
  await screen.findByText("Shortcut updated for Search chats.");
  expect(api.saveShortcuts.mock.calls[1]).toEqual(api.saveShortcuts.mock.calls[0]);
});

it("checks for collisions on individual restore and can restore a custom action to unassigned", async () => {
  const keys = { ...defaultKeys, search: "Mod+Shift+P", terminal: "Mod+K" };
  const api = await setup(keys);
  start();
  fireEvent.click(getButton("Restore default"));
  expect(screen.getByRole("alert")).toHaveTextContent("Already used by Toggle terminal panel");
  expect(getButton("Save")).toBeDisabled();
  fireEvent.click(getButton("Cancel"));
  start("Change shortcut for Toggle terminal panel");
  fireEvent.click(getButton("Restore default"));
  expect(screen.getByRole("status")).toHaveTextContent("Saving will leave this action unassigned.");
  fireEvent.click(getButton("Save"));
  await screen.findByText("Default restored for Toggle terminal panel.");
  expect(api.saveShortcuts).toHaveBeenCalledExactlyOnceWith({ ...keys, terminal: "" });
});

it("lists only changed bindings, starts on Cancel and restores all atomically after retry", async () => {
  const api = await setup({ ...defaultKeys, search: "Mod+Shift+P", pending: "Mod+K" });
  api.saveShortcuts.mockRejectedValueOnce(new Error("failed"));
  fireEvent.click(getButton("Restore all defaults"));
  expect(getButton("Cancel")).toHaveFocus();
  const list = within(screen.getByRole("dialog")).getByRole("list");
  expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  expect(list).toHaveTextContent("Search chats");
  expect(list).toHaveTextContent("Open Needs you");
  fireEvent.click(getButton("Restore defaults"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Current shortcuts are unchanged.");
  expect(within(list).getByLabelText("Ctrl+Shift+P")).toBeVisible();
  fireEvent.click(getButton("Retry"));
  await screen.findByText("Default shortcuts restored.");
  expect(getButton("Restore all defaults")).toBeDisabled();
  expect(api.saveShortcuts.mock.calls).toEqual([[defaultKeys], [defaultKeys]]);
  await waitFor(() => expect(getButton("Change shortcut for New task")).toHaveFocus());
});
