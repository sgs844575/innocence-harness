// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import type { AttachmentDraftDto, HarnessSettings } from "../../../shared/ipc";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "@innocenceharness/attachment-runtime";
import { Composer } from "./Composer";
import { createComposerDrafts, type ComposerDrafts } from "../state/composerDrafts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as { innocencecode?: unknown }).innocencecode;
});

const settings = {
  profiles: [{ id: "p1", name: "Provider", kind: "openai", apiKey: "", baseURL: "", enabled: true, models: [{ id: "model-1", source: "preset" }] }],
  activeProfileId: "p1",
  activeModel: "model-1",
  workspaceRoot: "D:/workspace",
  permissionMode: "full",
  reasoningEffort: "high",
} as unknown as HarnessSettings;
const t = (key: string) => key;

const imagePart: AttachmentDraftDto["part"] = {
  type: "attachment",
  name: "source.png",
  source: { key: "sha256:1111111111111111111111111111111111111111111111111111111111111111", mediaType: "image/png", byteLength: 10 },
  representations: [{ kind: "image", content: { key: "sha256:2222222222222222222222222222222222222222222222222222222222222222", mediaType: "image/png", byteLength: 10 } }],
};
const sourceAttachment: AttachmentDraftDto = {
  part: imagePart,
  preview: { kind: "image", thumbnailKey: imagePart.source.key, width: 24, height: 24 },
  warnings: [],
};

function mockAttachBridge() {
  (window as unknown as { innocencecode: unknown }).innocencecode = {
    listAgentModes: vi.fn(async () => [{ id: "default", title: "Default" }]),
    onPluginsChanged: vi.fn(() => () => {}),
    importAttachmentBytes: vi.fn(async (name: string) => ({
      part: { ...imagePart, name },
      preview: { kind: "image" as const, thumbnailKey: imagePart.source.key, width: 24, height: 24 },
      warnings: [],
    })),
  };
}

function mockFile(name = "source.png"): File {
  return new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "application/octet-stream" });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function typeInto(text: string): HTMLTextAreaElement {
  const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: text, selectionStart: text.length, selectionEnd: text.length } });
  return textarea;
}

function renderSessionComposer(sessionId: string | undefined, extra: Partial<Parameters<typeof Composer>[0]> = {}) {
  return render(
    <Composer
      t={t}
      mode="existing"
      streaming={false}
      settings={settings}
      onPatchSettings={() => {}}
      onSend={() => {}}
      onStop={() => {}}
      sessionId={sessionId}
      {...extra}
    />,
  );
}

function sessionComposer(sessionId: string, composerDrafts: ComposerDrafts, extra: Partial<Parameters<typeof Composer>[0]> = {}) {
  return (
    <Composer
      key={sessionId}
      t={t} mode="existing" streaming={false} settings={settings} onPatchSettings={() => {}}
      onSend={() => {}} onStop={() => {}} sessionId={sessionId} composerDrafts={composerDrafts} {...extra}
    />
  );
}

function importAttachment(name = "source.png") {
  fireEvent.change(screen.getByTestId("composer-file-input"), { target: { files: [mockFile(name)] } });
}

describe("Composer session drafts", () => {
  it("keeps the source draft and the new child blank", () => {
    const composerDrafts = createComposerDrafts();
    const view = renderSessionComposer("source", { composerDrafts });
    typeInto("keep source draft");
    view.rerender(
      <Composer
        t={t} mode="existing" streaming={false} settings={settings} onPatchSettings={() => {}}
        onSend={() => {}} onStop={() => {}} key="child" sessionId="child" composerDrafts={composerDrafts}
      />,
    );
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(composerDrafts.read("source")?.text).toBe("keep source draft");
  });

  it("restores only the source draft when returning from the child", () => {
    const composerDrafts = createComposerDrafts();
    const view = renderSessionComposer("source", { composerDrafts });
    typeInto("keep source draft");
    view.rerender(
      <Composer
        t={t} mode="existing" streaming={false} settings={settings} onPatchSettings={() => {}}
        onSend={() => {}} onStop={() => {}} key="child" sessionId="child" composerDrafts={composerDrafts}
      />,
    );
    typeInto("child draft");
    view.rerender(
      <Composer
        t={t} mode="existing" streaming={false} settings={settings} onPatchSettings={() => {}}
        onSend={() => {}} onStop={() => {}} key="source" sessionId="source" composerDrafts={composerDrafts}
      />,
    );
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("keep source draft");
  });

  it("restores ready attachments to their source session", async () => {
    mockAttachBridge();
    const composerDrafts = createComposerDrafts();
    const view = renderSessionComposer("source", { composerDrafts, visionSupported: true });
    fireEvent.change(screen.getByTestId("composer-file-input"), { target: { files: [mockFile()] } });
    await waitFor(() => expect(screen.getByText("source.png")).toBeTruthy());
    view.rerender(
      <Composer
        t={t} mode="existing" streaming={false} settings={settings} onPatchSettings={() => {}}
        onSend={() => {}} onStop={() => {}} key="child" sessionId="child" composerDrafts={composerDrafts} visionSupported={true}
      />,
    );
    expect(screen.queryByText("source.png")).toBeNull();
    view.rerender(
      <Composer
        t={t} mode="existing" streaming={false} settings={settings} onPatchSettings={() => {}}
        onSend={() => {}} onStop={() => {}}
        key="source" sessionId="source" composerDrafts={composerDrafts} visionSupported={true}
      />,
    );
    expect(await screen.findByText("source.png")).toBeTruthy();
  });

  it("keeps both files from a single batch import", async () => {
    mockAttachBridge();
    const composerDrafts = createComposerDrafts();
    renderSessionComposer("source", { composerDrafts, visionSupported: true });
    fireEvent.change(screen.getByTestId("composer-file-input"), {
      target: { files: [mockFile("first.png"), mockFile("second.png")] },
    });
    expect(await screen.findByText("first.png")).toBeTruthy();
    expect(await screen.findByText("second.png")).toBeTruthy();
    expect(composerDrafts.read("source")?.attachments.map((attachment) => attachment.part.name))
      .toEqual(["first.png", "second.png"]);
  });

  it("keeps an earlier attachment when imports overlap", async () => {
    const first = deferred<{ part: AttachmentDraftDto["part"]; preview: AttachmentDraftDto["preview"]; warnings: string[] }>();
    const importAttachmentBytes = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(async (name: string) => ({
        part: { ...imagePart, name },
        preview: sourceAttachment.preview,
        warnings: [],
      }));
    (window as unknown as { innocencecode: unknown }).innocencecode = {
      listAgentModes: vi.fn(async () => [{ id: "default", title: "Default" }]),
      onPluginsChanged: vi.fn(() => () => {}),
      importAttachmentBytes,
    };
    const composerDrafts = createComposerDrafts();
    renderSessionComposer("source", { composerDrafts, visionSupported: true });
    importAttachment("first.png");
    await waitFor(() => expect(importAttachmentBytes).toHaveBeenCalledTimes(1));
    importAttachment("second.png");
    expect(await screen.findByText("second.png")).toBeTruthy();
    await act(async () => first.resolve({ part: { ...imagePart, name: "first.png" }, preview: sourceAttachment.preview, warnings: [] }));
    expect(screen.getByText("first.png")).toBeTruthy();
    expect(screen.getByText("second.png")).toBeTruthy();
    expect(composerDrafts.read("source")?.attachments.map((attachment) => attachment.part.name))
      .toEqual(["second.png", "first.png"]);
  });

  it("does not re-add an attachment removed while an import is pending", async () => {
    const importing = deferred<{ part: AttachmentDraftDto["part"]; preview: AttachmentDraftDto["preview"]; warnings: string[] }>();
    const importAttachmentBytes = vi.fn(() => importing.promise);
    (window as unknown as { innocencecode: unknown }).innocencecode = {
      listAgentModes: vi.fn(async () => [{ id: "default", title: "Default" }]),
      onPluginsChanged: vi.fn(() => () => {}),
      importAttachmentBytes,
    };
    const existing = { ...sourceAttachment, part: { ...imagePart, name: "existing.png" } };
    const composerDrafts = createComposerDrafts();
    composerDrafts.write("source", { text: "keep", attachments: [existing] });
    renderSessionComposer("source", { composerDrafts, visionSupported: true });
    importAttachment();
    await waitFor(() => expect(importAttachmentBytes).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "composer.attach.remove" }));
    await act(async () => importing.resolve({ part: imagePart, preview: sourceAttachment.preview, warnings: [] }));
    expect(screen.queryByText("existing.png")).toBeNull();
    expect(screen.getByText("source.png")).toBeTruthy();
    expect(composerDrafts.read("source")?.attachments.map((attachment) => attachment.part.name))
      .toEqual(["source.png"]);
  });

  it("does not restore an old rejected send over a newly added attachment", async () => {
    const sending = deferred<void>();
    const composerDrafts = createComposerDrafts();
    renderSessionComposer("source", { composerDrafts, visionSupported: true, onSend: () => sending.promise });
    fireEvent.keyDown(typeInto("old send"), { key: "Enter" });
    mockAttachBridge();
    importAttachment("new.png");
    expect(await screen.findByText("new.png")).toBeTruthy();
    await act(async () => sending.reject(new Error("gate")));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(screen.getByText("new.png")).toBeTruthy();
    expect(composerDrafts.read("source")?.text).toBe("");
    expect(composerDrafts.read("source")?.attachments.map((attachment) => attachment.part.name))
      .toEqual(["new.png"]);
  });

  it("does not move a late send failure into the child or steal its focus", async () => {
    const sending = deferred<void>();
    const composerDrafts = createComposerDrafts();
    const view = renderSessionComposer("source", { composerDrafts, onSend: () => sending.promise });
    const sourceTextarea = typeInto("source send");
    fireEvent.keyDown(sourceTextarea, { key: "Enter" });
    view.rerender(
      <Composer
        t={t} mode="existing" streaming={false} settings={settings} onPatchSettings={() => {}}
        onSend={() => {}} onStop={() => {}} key="child" sessionId="child" composerDrafts={composerDrafts}
      />,
    );
    const childTextarea = typeInto("child draft");
    childTextarea.focus();
    await act(async () => sending.reject(new Error("gate")));
    await act(async () => { await Promise.resolve(); });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("child draft");
    expect(document.activeElement).toBe(childTextarea);
    expect(composerDrafts.read("source")?.text).toBe("source send");
    view.rerender(
      <Composer
        t={t} mode="existing" streaming={false} settings={settings} onPatchSettings={() => {}}
        onSend={() => {}} onStop={() => {}} key="source" sessionId="source" composerDrafts={composerDrafts}
      />,
    );
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("source send");
  });

  it("restores a rejected send in StrictMode after effect replay", async () => {
    const sending = deferred<void>();
    const composerDrafts = createComposerDrafts();
    render(
      <StrictMode>
        {sessionComposer("source", composerDrafts, { onSend: () => sending.promise })}
      </StrictMode>,
    );
    const textarea = typeInto("strict send");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(composerDrafts.read("source")).toBeNull();
    await act(async () => sending.reject(new Error("gate")));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("strict send");
    expect(composerDrafts.read("source")?.text).toBe("strict send");
  });

  it("restores a late source rejection when the origin is reopened after pruning", async () => {
    const sending = deferred<void>();
    const composerDrafts = createComposerDrafts();
    const view = renderSessionComposer("source", { composerDrafts, onSend: () => sending.promise });
    fireEvent.keyDown(typeInto("source send"), { key: "Enter" });
    view.rerender(sessionComposer("child", composerDrafts));
    composerDrafts.prune(new Set(["child"]));
    view.rerender(sessionComposer("source", composerDrafts));
    typeInto("newer reopened draft");
    await act(async () => sending.reject(new Error("gate")));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("newer reopened draft");
    expect(composerDrafts.read("source")?.text).toBe("newer reopened draft");
  });

  it("does not resurrect a pruned origin when no newer draft exists", async () => {
    const sending = deferred<void>();
    const composerDrafts = createComposerDrafts();
    const view = renderSessionComposer("source", { composerDrafts, onSend: () => sending.promise });
    fireEvent.keyDown(typeInto("deleted send"), { key: "Enter" });
    view.rerender(sessionComposer("child", composerDrafts));
    composerDrafts.prune(new Set(["child"]));
    await act(async () => sending.reject(new Error("gate")));
    expect(composerDrafts.read("source")).toBeNull();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  it("does not append a late attachment import to a pruned origin", async () => {
    const importing = deferred<{ part: AttachmentDraftDto["part"]; preview: AttachmentDraftDto["preview"]; warnings: string[] }>();
    (window as unknown as { innocencecode: unknown }).innocencecode = {
      listAgentModes: vi.fn(async () => [{ id: "default", title: "Default" }]),
      onPluginsChanged: vi.fn(() => () => {}),
      importAttachmentBytes: vi.fn(() => importing.promise),
    };
    const composerDrafts = createComposerDrafts();
    const view = renderSessionComposer("source", { composerDrafts, visionSupported: true });
    importAttachment();
    await waitFor(() => expect(composerDrafts.read("source")).toBeNull());
    view.rerender(sessionComposer("child", composerDrafts));
    composerDrafts.prune(new Set(["child"]));
    await act(async () => importing.resolve({ part: imagePart, preview: sourceAttachment.preview, warnings: [] }));
    expect(composerDrafts.read("source")).toBeNull();
    expect(composerDrafts.read("child")).toBeNull();
    expect(screen.queryByText("source.png")).toBeNull();
  });

  it("does not append an old attachment import over a newer successful send", async () => {
    const importing = deferred<{ part: AttachmentDraftDto["part"]; preview: AttachmentDraftDto["preview"]; warnings: string[] }>();
    const importAttachmentBytes = vi.fn(() => importing.promise);
    (window as unknown as { innocencecode: unknown }).innocencecode = {
      listAgentModes: vi.fn(async () => [{ id: "default", title: "Default" }]),
      onPluginsChanged: vi.fn(() => () => {}),
      importAttachmentBytes,
    };
    const composerDrafts = createComposerDrafts();
    const view = renderSessionComposer("source", {
      composerDrafts, visionSupported: true,
      onSend: vi.fn(async () => {}),
    });
    importAttachment();
    await waitFor(() => expect(importAttachmentBytes).toHaveBeenCalledTimes(1));
    await act(async () => importing.resolve({ part: imagePart, preview: sourceAttachment.preview, warnings: [] }));
    typeInto("newer send");
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(""));
    expect(composerDrafts.read("source")).toBeNull();
    view.rerender(sessionComposer("child", composerDrafts, { visionSupported: true }));
    expect(composerDrafts.read("source")).toBeNull();
    expect(composerDrafts.read("child")).toBeNull();
  });

  it("preserves newer attachments when a late import resolves after reopening", async () => {
    const importing = deferred<{ part: AttachmentDraftDto["part"]; preview: AttachmentDraftDto["preview"]; warnings: string[] }>();
    (window as unknown as { innocencecode: unknown }).innocencecode = {
      listAgentModes: vi.fn(async () => [{ id: "default", title: "Default" }]),
      onPluginsChanged: vi.fn(() => () => {}),
      importAttachmentBytes: vi.fn(() => importing.promise),
    };
    const newer = { ...sourceAttachment, part: { ...imagePart, name: "newer.png" } };
    const composerDrafts = createComposerDrafts();
    composerDrafts.write("source", { text: "newer reopened draft", attachments: [newer] });
    const view = renderSessionComposer("source", { composerDrafts, visionSupported: true });
    expect(screen.getByText("newer.png")).toBeTruthy();
    view.rerender(sessionComposer("child", composerDrafts, { visionSupported: true }));
    composerDrafts.prune(new Set(["child"]));
    await act(async () => importing.resolve({ part: imagePart, preview: sourceAttachment.preview, warnings: [] }));
    expect(composerDrafts.read("source")).toBeNull();
  });

  it("preserves newer text and attachments when a late source rejection resolves", async () => {
    const sending = deferred<void>();
    const newer = { ...sourceAttachment, part: { ...imagePart, name: "newer.png" } };
    const composerDrafts = createComposerDrafts();
    const view = renderSessionComposer("source", { composerDrafts, onSend: () => sending.promise });
    fireEvent.keyDown(typeInto("old send"), { key: "Enter" });
    view.rerender(sessionComposer("child", composerDrafts));
    composerDrafts.write("source", { text: "newer reopened draft", attachments: [newer] });
    await act(async () => sending.reject(new Error("gate")));
    expect(composerDrafts.read("source")).toEqual({ text: "newer reopened draft", attachments: [newer] });
  });

  it("preserves a newer local draft when an old send is rejected", async () => {
    const sending = deferred<void>();
    const composerDrafts = createComposerDrafts();
    const view = renderSessionComposer("source", { composerDrafts, onSend: () => sending.promise });
    const textarea = typeInto("first send");
    fireEvent.keyDown(textarea, { key: "Enter" });
    typeInto("newer draft");
    await act(async () => sending.reject(new Error("gate")));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("newer draft");
    view.unmount();
    expect(composerDrafts.read("source")?.text).toBe("newer draft");
  });

  it("does not restore an old rejection over a later successful send", async () => {
    const first = deferred<void>();
    const onSend = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce(undefined);
    const composerDrafts = createComposerDrafts();
    renderSessionComposer("source", { composerDrafts, onSend });
    const textarea = typeInto("first send");
    fireEvent.keyDown(textarea, { key: "Enter" });
    typeInto("second send");
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    await act(async () => first.reject(new Error("late gate")));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(composerDrafts.read("source")).toBeNull();
  });

  it("does not let an old attachment import append to the child", async () => {
    const importing = deferred<{ part: AttachmentDraftDto["part"]; preview: AttachmentDraftDto["preview"]; warnings: string[] }>();
    const importAttachmentBytes = vi.fn(() => importing.promise);
    (window as unknown as { innocencecode: unknown }).innocencecode = {
      listAgentModes: vi.fn(async () => [{ id: "default", title: "Default" }]),
      onPluginsChanged: vi.fn(() => () => {}),
      importAttachmentBytes,
    };
    const composerDrafts = createComposerDrafts();
    const view = renderSessionComposer("source", { composerDrafts, visionSupported: true });
    fireEvent.change(screen.getByTestId("composer-file-input"), { target: { files: [mockFile()] } });
    await waitFor(() => expect(importAttachmentBytes).toHaveBeenCalledTimes(1));
    view.rerender(
      <Composer
        t={t} mode="existing" streaming={false} settings={settings} onPatchSettings={() => {}}
        onSend={() => {}} onStop={() => {}} key="child" sessionId="child" composerDrafts={composerDrafts} visionSupported={true}
      />,
    );
    await act(async () => importing.resolve({ part: imagePart, preview: sourceAttachment.preview, warnings: [] }));
    expect(screen.queryByText("source.png")).toBeNull();
    expect(composerDrafts.read("child")).toBeNull();
    expect(composerDrafts.read("source")?.attachments).toHaveLength(1);
  });

  it("caps a late attachment import at the per-message attachment limit", async () => {
    const importing = deferred<{ part: AttachmentDraftDto["part"]; preview: AttachmentDraftDto["preview"]; warnings: string[] }>();
    const importAttachmentBytes = vi.fn(() => importing.promise);
    (window as unknown as { innocencecode: unknown }).innocencecode = {
      listAgentModes: vi.fn(async () => [{ id: "default", title: "Default" }]),
      onPluginsChanged: vi.fn(() => () => {}),
      importAttachmentBytes,
    };
    const existing = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE - 1 }, (_, index) => ({
      ...sourceAttachment,
      part: { ...imagePart, name: `existing-${index}.png` },
    }));
    const composerDrafts = createComposerDrafts();
    composerDrafts.write("source", { text: "keep", attachments: existing });
    const view = renderSessionComposer("source", { composerDrafts, visionSupported: true });
    expect(screen.getAllByRole("button", { name: "composer.attach.remove" })).toHaveLength(MAX_ATTACHMENTS_PER_MESSAGE - 1);
    importAttachment();
    await waitFor(() => expect(importAttachmentBytes).toHaveBeenCalledTimes(1));
    view.rerender(sessionComposer("child", composerDrafts, { visionSupported: true }));
    await act(async () => importing.resolve({ part: imagePart, preview: sourceAttachment.preview, warnings: [] }));
    expect(composerDrafts.read("source")?.attachments).toHaveLength(MAX_ATTACHMENTS_PER_MESSAGE);
    expect(composerDrafts.read("source")?.attachments.at(-1)?.part.name).toBe("source.png");
  });

  it("rejects a late attachment import that would exceed the per-message limit", async () => {
    const importing = deferred<{ part: AttachmentDraftDto["part"]; preview: AttachmentDraftDto["preview"]; warnings: string[] }>();
    const importAttachmentBytes = vi.fn(() => importing.promise);
    (window as unknown as { innocencecode: unknown }).innocencecode = {
      listAgentModes: vi.fn(async () => [{ id: "default", title: "Default" }]),
      onPluginsChanged: vi.fn(() => () => {}),
      importAttachmentBytes,
    };
    const existing = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE }, (_, index) => ({
      ...sourceAttachment,
      part: { ...imagePart, name: `existing-${index}.png` },
    }));
    const composerDrafts = createComposerDrafts();
    composerDrafts.write("source", { text: "keep", attachments: existing });
    const view = renderSessionComposer("source", { composerDrafts, visionSupported: true });
    view.rerender(sessionComposer("child", composerDrafts, { visionSupported: true }));
    await act(async () => importing.resolve({ part: imagePart, preview: sourceAttachment.preview, warnings: [] }));
    expect(composerDrafts.read("source")?.attachments).toEqual(existing);
  });

  it("allows a late import to fill the last attachment slot while mounted", async () => {
    const importing = deferred<{ part: AttachmentDraftDto["part"]; preview: AttachmentDraftDto["preview"]; warnings: string[] }>();
    const importAttachmentBytes = vi.fn(() => importing.promise);
    (window as unknown as { innocencecode: unknown }).innocencecode = {
      listAgentModes: vi.fn(async () => [{ id: "default", title: "Default" }]),
      onPluginsChanged: vi.fn(() => () => {}),
      importAttachmentBytes,
    };
    const existing = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE - 1 }, (_, index) => ({
      ...sourceAttachment,
      part: { ...imagePart, name: `existing-${index}.png` },
    }));
    const composerDrafts = createComposerDrafts();
    composerDrafts.write("source", { text: "keep", attachments: existing });
    renderSessionComposer("source", { composerDrafts, visionSupported: true });
    importAttachment();
    await act(async () => importing.resolve({ part: imagePart, preview: sourceAttachment.preview, warnings: [] }));
    expect(composerDrafts.read("source")?.attachments).toHaveLength(MAX_ATTACHMENTS_PER_MESSAGE);
    expect(screen.getAllByRole("button", { name: "composer.attach.remove" })).toHaveLength(MAX_ATTACHMENTS_PER_MESSAGE);
  });

  it("rejects an import that would exceed the per-message limit while mounted", async () => {
    mockAttachBridge();
    const existing = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE }, (_, index) => ({
      ...sourceAttachment,
      part: { ...imagePart, name: `existing-${index}.png` },
    }));
    const composerDrafts = createComposerDrafts();
    composerDrafts.write("source", { text: "keep", attachments: existing });
    renderSessionComposer("source", { composerDrafts, visionSupported: true });
    importAttachment();
    await waitFor(() => expect(screen.getByText("composer.attach.tooMany")).toBeTruthy());
    expect(composerDrafts.read("source")?.attachments).toEqual(existing);
  });

  it("keeps landing and auxiliary composers local when no session id is supplied", () => {
    const composerDrafts: ComposerDrafts = createComposerDrafts();
    const view = renderSessionComposer(undefined);
    typeInto("local draft");
    expect(composerDrafts.read("undefined")).toBeNull();
    view.rerender(
      <Composer t={t} mode="landing" streaming={false} settings={settings} onPatchSettings={() => {}}
        onSend={() => {}} onStop={() => {}} draft={{ text: "quick prompt", nonce: 1 }} />,
    );
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("quick prompt");
  });
});
