// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { defaultKeys, type ShortcutApi, type ShortcutKeys } from "../../../shared/shortcuts";
import { ShortcutContext, useShortcutPreferences } from "./shortcuts";
import { AppShell } from "../components/AppShell";

afterEach(cleanup);
const keys = { ...defaultKeys, search: "Mod+Shift+P", terminal: "Mod+Alt+T", branch: "Mod+Alt+B", pending: "Mod+Shift+J" };

function mount(platform = "win32") {
  const open = vi.fn(), shortcut = vi.fn(), create = vi.fn(), workspace = vi.fn();
  const client: ShortcutApi = { getShortcuts: async () => keys, saveShortcuts: async (next) => next };
  function View() {
    const settings = useShortcutPreferences(client, platform);
    return <ShortcutContext.Provider value={settings}>
      <AppShell titleBar={() => null} sidebar={null} onOpenSearch={open} onNewSession={create}
        onOpenWorkspace={workspace} onShortcut={shortcut} main={() => <>
          {settings.ready && <span>ready</span>}
          <textarea aria-label="composer" />
          <div data-testid="dock-terminal-host"><textarea aria-label="terminal" /></div>
          <div role="alertdialog" data-request-id="1"><textarea aria-label="note" /></div>
          <button onKeyDown={(event) => event.preventDefault()}>local</button>
        </>} />
    </ShortcutContext.Provider>;
  }
  render(<View />);
  return { open, shortcut, create, workspace };
}

it("keeps the last committed set through a pending or rejected write", async () => {
  let accept!: (value: ShortcutKeys) => void;
  const client = { getShortcuts: async () => defaultKeys, saveShortcuts: vi.fn<ShortcutApi["saveShortcuts"]>()
    .mockRejectedValueOnce(new Error("busy")).mockImplementationOnce(() => new Promise((resolve) => { accept = resolve; })) };
  const hook = renderHook(() => useShortcutPreferences(client, "win32"));
  await waitFor(() => expect(hook.result.current.ready).toBe(true));
  await expect(hook.result.current.save(keys)).rejects.toThrow();
  expect(hook.result.current.label("search")).toBe("Ctrl+K");
  const pending = hook.result.current.save(keys);
  await waitFor(() => expect(client.saveShortcuts).toHaveBeenCalledTimes(2));
  expect(hook.result.current.label("search")).toBe("Ctrl+K");
  await act(async () => { accept(keys); await pending; });
  expect(hook.result.current.label("search")).toBe("Ctrl+Shift+P");
});

it("uses exact modifiers and leaves consumed input, terminal, approvals and open dialogs alone", async () => {
  const { open, shortcut } = mount();
  await screen.findByText("ready");
  const press = { ctrlKey: true, shiftKey: true, key: "P" };
  for (const extra of [{ key: "k", shiftKey: false }, { altKey: true }, { repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
    fireEvent.keyDown(window, { ...press, ...extra });
  }
  for (const target of [screen.getByLabelText("terminal"), screen.getByLabelText("note"), screen.getByText("local")]) {
    fireEvent.keyDown(target, press);
  }
  const overlay = render(<div role="dialog" data-shortcut-dialog="" />);
  fireEvent.keyDown(window, press);
  overlay.unmount();
  expect(open).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByLabelText("composer"), press);
  expect(open).toHaveBeenCalledOnce();
  for (const key of ["t", "b"]) fireEvent.keyDown(window, { key, ctrlKey: true, altKey: true });
  fireEvent.keyDown(window, { ...press, key: "j" });
  expect(shortcut.mock.calls.flat()).toEqual(["terminal", "branch", "pending"]);
});

it("accepts only the platform primary modifier and retains the fixed workspace shortcut", async () => {
  const { create, workspace } = mount("darwin");
  await screen.findByText("ready");
  for (const key of ["n", "o"]) {
    fireEvent.keyDown(window, { key, ctrlKey: true });
    fireEvent.keyDown(window, { key, ctrlKey: true, metaKey: true });
    fireEvent.keyDown(window, { key, metaKey: true });
  }
  expect(create).toHaveBeenCalledOnce();
  expect(workspace).toHaveBeenCalledOnce();
});
