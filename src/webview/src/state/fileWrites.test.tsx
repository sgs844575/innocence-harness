// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { FileWritesApi, WriteActor, WriteRecord, WriteSnapshot } from "../../../shared/fileWrites";
import { FileWriteBack, FileWriteProvider, FileWriteScope, useFileWrite } from "./fileWrites";

const parent: WriteActor = { invocationId: "same", sessionId: "first", title: "Same", createdAt: 7 };
const child: WriteActor = {
  ...parent, sessionId: "second", createdAt: 9, childId: "worker", parentInvocationId: "task",
};
const writer: WriteRecord = { actor: child, relative: "code.ts", kind: "writing" };
const denied: WriteRecord = { actor: parent, owner: child, relative: "code.ts", kind: "busy" };
const sessions = [parent, child].map((actor) => ({
  id: actor.sessionId, title: actor.title, createdAt: actor.createdAt, updatedAt: 15, messageCount: 1,
}));

function Probe() {
  const { record, activeOwner, locate, targeted } = useFileWrite("same");
  return <button type="button" disabled={!locate} onClick={locate} data-targeted={targeted}>
    {record?.kind ?? "none"} {activeOwner ? "active" : "off"}
  </button>;
}

function fixture() {
  let notify!: (state: WriteSnapshot) => void;
  const off = vi.fn(), onGo = vi.fn(), onUnavailable = vi.fn();
  const locate = vi.fn<FileWritesApi["locateFileWrite"]>(async (id) => id === "first" ? parent : child);
  const client: FileWritesApi = {
    fileWrites: vi.fn(async () => ({ revision: 0, records: [] })),
    onFileWrites(listener) { notify = listener; return off; },
    locateFileWrite: locate,
  };
  const view = (current = parent, archived = {}) =>
    <FileWriteProvider {...{ sessions, client, archived, onGo, onUnavailable }} activeId={current.sessionId}>
      <FileWriteScope sessionId={current.sessionId} childId={current.childId}>
        <FileWriteBack sessionId={current.sessionId} childId={current.childId} t={key => key} />
        <Probe />
      </FileWriteScope>
    </FileWriteProvider>;
  const rendered = render(view());
  const emit = (revision: number, ...records: WriteRecord[]) => act(() => notify({ revision, records }));
  return { view, emit, rendered, locate, onGo, off, onUnavailable };
}

afterEach(cleanup);

it("isolates duplicate local ids across sessions and ignores late snapshots after release", async () => {
  const { emit, off, rendered, view } = fixture();
  emit(1, writer, denied);
  expect(screen.getByText("busy active")).toBeEnabled();
  emit(3, denied);
  emit(2, writer, denied);
  await act(async () => {});
  expect(screen.getByText("busy off")).toBeEnabled();
  rendered.rerender(view(parent, { second: true }));
  expect(screen.getByText("busy off")).toBeDisabled();
  rendered.unmount();
  expect(off).toHaveBeenCalledOnce();
});

it("uses rechecked session and child identity in both directions", async () => {
  const { emit, onGo, locate, rendered, view } = fixture();
  emit(1, writer, denied);
  fireEvent.click(screen.getByText("busy active"));
  await waitFor(() => expect(onGo).toHaveBeenCalledWith(child));
  rendered.rerender(view(child));
  expect(screen.getByText("writing off")).toHaveAttribute("data-targeted", "true");
  fireEvent.click(screen.getByText("fileWrites.back"));
  await waitFor(() => expect(onGo).toHaveBeenLastCalledWith(parent));
  expect(locate.mock.calls).toEqual([["second", "same"], ["first", "same"]]);
  rendered.rerender(view());
  expect(screen.queryByText("fileWrites.back")).toBeNull();
  expect(screen.getByText("busy active")).toHaveAttribute("data-targeted", "true");
});

it("does not jump to a replacement, an ambiguous row or a reused invocation in another run", async () => {
  const { emit, onGo, locate, onUnavailable } = fixture();
  emit(1, denied, denied);
  expect(screen.getByText("none off")).toBeDisabled();
  emit(2, { ...denied, actor: { ...parent, createdAt: 1 } });
  expect(screen.getByText("none off")).toBeDisabled();
  emit(3, denied);
  locate.mockResolvedValueOnce({ ...child, childId: "other" });
  fireEvent.click(screen.getByText("busy off"));
  await waitFor(() => expect(onUnavailable).toHaveBeenCalledOnce());
  expect(onGo).not.toHaveBeenCalled();
});

it("returns from a narrow writer drawer on a distinct Escape, keeping IME and nested dialogs local", async () => {
  const { emit, onGo, locate, view, rendered } = fixture();
  emit(1, writer, denied);
  fireEvent.click(screen.getByText("busy active"));
  await waitFor(() => expect(onGo).toHaveBeenCalledWith(child));
  rendered.rerender(view(child));
  const back = screen.getByText("fileWrites.back");
  const drawer = back.parentElement!;
  drawer.setAttribute("data-shell-drawer", "agents");
  drawer.setAttribute("role", "dialog");
  const inner = document.createElement("div");
  inner.setAttribute("role", "dialog");
  drawer.appendChild(inner);
  fireEvent.keyDown(inner, { key: "Escape" });
  fireEvent.keyDown(back, { key: "Escape", repeat: true });
  fireEvent.keyDown(back, { key: "Escape", isComposing: true });
  expect(locate).toHaveBeenCalledOnce();
  fireEvent.keyDown(drawer, { key: "Escape" });
  await waitFor(() => expect(onGo).toHaveBeenLastCalledWith(parent));
});
