import { MAX_ATTACHMENTS_PER_MESSAGE } from "@innocenceharness/attachment-runtime";
import { describe, expect, it } from "vitest";
import type { AttachmentDraftDto } from "../../../shared/ipc";
import { createComposerDrafts } from "./composerDrafts";

const attachment: AttachmentDraftDto = {
  part: {
    type: "attachment",
    name: "source.txt",
    source: { key: "sha256:1111111111111111111111111111111111111111111111111111111111111111", mediaType: "text/plain", byteLength: 4 },
    representations: [],
  },
  preview: { kind: "text", excerpt: "text" },
  warnings: [],
};

function sampleDrafts() {
  const drafts = createComposerDrafts();
  drafts.write("a", { text: "source draft", attachments: [attachment] });
  drafts.write("b", { text: "child draft", attachments: [] });
  return drafts;
}

describe("createComposerDrafts", () => {
  it("starts with an empty draft for an unseen session", () => {
    expect(createComposerDrafts().read("new")).toBeNull();
  });

  it("keeps drafts isolated by session and restores saved attachments", () => {
    const drafts = sampleDrafts();
    expect(drafts.read("a")).toEqual({ text: "source draft", attachments: [attachment] });
    expect(drafts.read("b")).toEqual({ text: "child draft", attachments: [] });
  });

  it("replaces a draft without mutating an earlier snapshot", () => {
    const drafts = sampleDrafts();
    const snapshot = drafts.read("a");
    drafts.write("a", { text: "edited", attachments: [] });
    expect(snapshot).toEqual({ text: "source draft", attachments: [attachment] });
    expect(drafts.read("a")).toEqual({ text: "edited", attachments: [] });
  });

  it("clears a send failure snapshot independently of the other session", () => {
    const drafts = sampleDrafts();
    drafts.clear("a");
    expect(drafts.read("a")).toBeNull();
    expect(drafts.read("b")).toEqual({ text: "child draft", attachments: [] });
  });

  it("prunes only sessions outside the live set", () => {
    const drafts = sampleDrafts();
    drafts.prune(new Set(["b"]));
    expect(drafts.read("a")).toBeNull();
    expect(drafts.read("b")).toEqual({ text: "child draft", attachments: [] });
  });

  it("invalidates pending writes when a session is pruned", () => {
    const drafts = createComposerDrafts();
    const owner = drafts.acquire("a");
    drafts.write("a", { text: "source draft", attachments: [] });
    const restore = owner.beginSend();
    const append = owner.beginImport();
    drafts.prune(new Set(["b"]));
    expect(drafts.read("a")).toBeNull();
    expect(restore({ text: "late failure", attachments: [] })).toBe(false);
    expect(append(attachment)).toBe("stale");
    expect(drafts.read("a")).toBeNull();
  });

  it("does not resurrect a cleared draft with a stale failed send", () => {
    const drafts = createComposerDrafts();
    const owner = drafts.acquire("a");
    drafts.write("a", { text: "first send", attachments: [] });
    const restore = owner.beginSend();
    drafts.clear("a");
    drafts.write("a", { text: "second send", attachments: [] });
    drafts.clear("a");
    expect(restore({ text: "first send", attachments: [] })).toBe(false);
    expect(drafts.read("a")).toBeNull();
  });

  it("keeps pending writes owned by the reopened composer instead of the old mount", () => {
    const drafts = createComposerDrafts();
    const oldOwner = drafts.acquire("a");
    drafts.write("a", { text: "source draft", attachments: [] });
    const oldRestore = oldOwner.beginSend();
    const oldAppend = oldOwner.beginImport();
    drafts.prune(new Set(["b"]));
    const reopenedOwner = drafts.acquire("a");
    drafts.write("a", { text: "newer draft", attachments: [] });
    expect(oldRestore({ text: "old send", attachments: [] })).toBe(false);
    expect(oldAppend(attachment)).toBe("stale");
    expect(drafts.read("a")).toEqual({ text: "newer draft", attachments: [] });
    expect(reopenedOwner.beginImport()(attachment)).toBe("appended");
    expect(drafts.read("a")).toEqual({ text: "newer draft", attachments: [attachment] });
  });

  it("allows pending writes while the origin still owns an empty draft", () => {
    const drafts = createComposerDrafts();
    const owner = drafts.acquire("a");
    expect(owner.beginSend()({ text: "failed send", attachments: [attachment] })).toBe(true);
    expect(drafts.read("a")).toEqual({ text: "failed send", attachments: [attachment] });
    expect(owner.beginImport()(attachment)).toBe("appended");
    expect(drafts.read("a")?.attachments).toHaveLength(2);
  });

  it("does not replace newer text or attachments with a pending write", () => {
    const drafts = createComposerDrafts();
    const owner = drafts.acquire("a");
    drafts.write("a", { text: "source draft", attachments: [] });
    const restore = owner.beginSend();
    drafts.write("a", { text: "newer draft", attachments: [attachment] });
    expect(restore({ text: "failed send", attachments: [] })).toBe(false);
    expect(drafts.read("a")).toEqual({ text: "newer draft", attachments: [attachment] });
  });

  it("does not append an import that would exceed the attachment limit", () => {
    const drafts = createComposerDrafts();
    const owner = drafts.acquire("a");
    const existing = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE }, (_, index) => ({
      ...attachment,
      part: { ...attachment.part, name: `existing-${index}.txt` },
    }));
    drafts.write("a", { text: "keep", attachments: existing });
    expect(owner.beginImport()(attachment)).toBe("too-many");
    expect(drafts.read("a")?.attachments).toEqual(existing);
  });

  it("invalidates imports after clear but not after a newer text edit", () => {
    const drafts = createComposerDrafts();
    const owner = drafts.acquire("a");
    const clearedAppend = owner.beginImport();
    drafts.clear("a");
    expect(clearedAppend(attachment)).toBe("stale");
    const liveAppend = owner.beginImport();
    drafts.write("a", { text: "newer text", attachments: [] });
    expect(liveAppend(attachment)).toBe("appended");
    expect(drafts.read("a")).toEqual({ text: "newer text", attachments: [attachment] });
  });

  it("keeps empty text as a draft when it has ready attachments", () => {
    const drafts = createComposerDrafts();
    drafts.write("attachment-only", { text: "", attachments: [attachment] });
    expect(drafts.read("attachment-only")).toEqual({ text: "", attachments: [attachment] });
  });
});
