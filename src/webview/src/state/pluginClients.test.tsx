// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { PluginInventory } from "../../../shared/ipc";
import { PluginClientsProvider, usePluginClients } from "./pluginClients";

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
