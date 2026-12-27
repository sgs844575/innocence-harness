// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { PluginInventory } from "../../../shared/ipc";
import { PluginClientsProvider, usePluginClients, type PluginClientLoader } from "./pluginClients";

function Summary() {
  const { panels, settings } = usePluginClients();
  return <span>{panels.length} / {settings.length}</span>;
}

it("subscribes to changes, removes slots on disable and releases the listener on unmount", async () => {
  const inventory: PluginInventory = [
    { id: "diary", title: "Diary", client: true, state: "active", core: false, toggleable: true, via: "default" },
  ];
  let changed!: () => void;
  const unsubscribe = vi.fn();
  const bridge = {
    getPluginInventory: async () => inventory,
    onPluginsChanged: (listener: () => void) => { changed = listener; return unsubscribe; },
  };
  const registrationCleanup = vi.fn();
  const view = render(
    <PluginClientsProvider bridge={bridge} loader={async () => ({
      default: (api) => {
        api.registerPanel({ id: "notes", labelKey: "notes.title", render: () => null });
        api.registerSettingsSection({ id: "times", labelKey: "times.title", render: () => null });
        return registrationCleanup;
      },
    })}>
      <Summary />
    </PluginClientsProvider>,
  );
  expect(await screen.findByText("1 / 1")).toBeInTheDocument();
  inventory[0].state = "disabled-by-config";
  await act(async () => changed());
  expect(screen.getByText("0 / 0")).toBeInTheDocument();
  expect(registrationCleanup).toHaveBeenCalledOnce();
  view.unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

function Panels() {
  const { panels } = usePluginClients();
  return panels.map((panel) => <div key={panel.key}>{panel.render()}</div>);
}

const notes = {
  id: "notes", title: "Notes", client: true, state: "active", core: false, toggleable: true, via: "default",
} as const;

it("只更新指定插件，另一面板的草稿、焦点和注册保留", async () => {
  const inventory: PluginInventory = [notes, { ...notes, id: "preview" }];
  let changed!: (id?: string) => void;
  const bridge = {
    getPluginInventory: vi.fn(async () => inventory),
    onPluginsChanged: (listener: (id?: string) => void) => { changed = listener; return vi.fn(); },
  };
  const activations: string[] = [];
  const loader: PluginClientLoader = async (url) => ({
    default(api) {
      const id = new URL(url).hostname;
      activations.push(id);
      api.registerPanel({ id, labelKey: id, render: () => <input aria-label={id} /> });
    },
  });
  const view = render(<PluginClientsProvider bridge={bridge} loader={loader}><Panels /></PluginClientsProvider>);
  const input = await screen.findByLabelText("notes");
  input.focus();
  fireEvent.change(input, { target: { value: "unsaved" } });
  await act(async () => changed());
  await act(async () => changed("preview"));
  bridge.getPluginInventory.mockRejectedValueOnce(new Error("busy"));
  await act(async () => changed());
  expect(activations).toEqual(["notes", "preview", "preview"]);
  expect(screen.getByLabelText("notes")).toBe(input);
  expect(input).toHaveFocus();
  expect(input).toHaveValue("unsaved");
  view.unmount();
});

it("替换宿主时等待同名插件前次异步清理，未受影响的模块可以立即启动", async () => {
  const bridge = {
    getPluginInventory: async () => [notes],
    onPluginsChanged: () => vi.fn(),
  };
  let finish!: () => void;
  const teardown = new Promise<void>((resolve) => { finish = resolve; });
  const cleanup = vi.fn(async () => teardown);
  const activations: string[] = [];
  const loader = (source: string): PluginClientLoader => async (url) => ({
    default(api) {
      const id = new URL(url).hostname;
      activations.push(source + id);
      api.registerPanel({ id, labelKey: id, render: () => source + id });
      if (source === "first-") return cleanup;
    },
  });
  const view = render(<PluginClientsProvider bridge={bridge} loader={loader("first-")}><Panels /></PluginClientsProvider>);
  await screen.findByText("first-notes");
  const next = { ...bridge, getPluginInventory: async () => [notes, { ...notes, id: "new" }] };
  view.rerender(<PluginClientsProvider bridge={next} loader={loader("second-")}><Panels /></PluginClientsProvider>);
  await screen.findByText("second-new");
  expect(screen.queryByText("first-notes")).toBeNull();
  expect(activations).toEqual(["first-notes", "second-new"]);
  view.rerender(<PluginClientsProvider bridge={bridge} loader={loader("last-")}><Panels /></PluginClientsProvider>);
  await act(async () => { finish(); });
  expect(await screen.findByText("last-notes")).toBeInTheDocument();
  expect(activations).toEqual(["first-notes", "second-new", "last-notes"]);
  expect(cleanup).toHaveBeenCalledOnce();
  view.unmount();
});
