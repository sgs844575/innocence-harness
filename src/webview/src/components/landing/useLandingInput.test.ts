// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { landingOwner, useLandingInput, type LandingSource } from "./useLandingInput";

it.each(["workbench", "skill"] as const)("处理原卡不改变 %s 欢迎页草稿所属，其他项目或新预填不继承", source => {
  const { result, rerender } = renderHook(visible => useLandingInput(visible), { initialProps: true });
  const open = (from: LandingSource, dir: string, text?: string) =>
    act(() => result.current.prepare(from, dir, text));
  const read = (dir: string) => result.current.props.composerDrafts!.read(landingOwner(result.current.props.draftSource, dir));
  const draft = { text: "User edits", attachments: [] };
  open(source, "A", "Suggested");
  result.current.props.composerDrafts!.write(landingOwner(source, "A"), draft);
  act(() => result.current.suspend("A"));
  rerender(false);
  open("chat", "B");
  expect(read("B")).toBeNull();
  open(source, "A", "A fresh task");
  expect(read("A")).toBeNull();
  open(source, "A", "Suggested");
  expect(read("A")).toEqual(draft);
  expect(result.current.props.draft).toBeUndefined();
  rerender(true);
  act(() => result.current.suspend("A"));
  rerender(false);
  act(() => result.current.resume("A"));
  expect(result.current.props.draftSource).toBe(source);
  expect(read("A")).toEqual(draft);
});

it("经设置页定位也能回到被打断的工作台草稿", () => {
  const { result, rerender } = renderHook((visible: boolean) => useLandingInput(visible), { initialProps: true });
  act(() => result.current.prepare("workbench", "A", "Outline"));
  const stored = result.current.props.composerDrafts!;
  stored.write(landingOwner("workbench", "A"), { text: "Unsaved", attachments: [] });
  rerender(false);
  act(() => result.current.suspend("A"));
  act(() => result.current.resume("A"));
  expect(result.current.props.draftSource).toBe("workbench");
  expect(result.current.props.composerDrafts).toBe(stored);
});

it("同项目被打断的不同任务、技能和普通输入分别恢复，默认回到最近被打断的入口", () => {
  const h = renderHook(() => useLandingInput(true));
  const view = () => h.result.current;
  const open = (from: LandingSource, seed?: string) => act(() => view().prepare(from, "A", seed));
  const owner = () => landingOwner(view().props.draftSource, "A");
  const read = () => view().props.composerDrafts!.read(owner());
  const store = (text: string) => {
    view().props.composerDrafts!.write(owner(), { text, attachments: [{
      part: { type: "attachment", name: text + ".txt", representations: [],
        source: { key: "sha256:" + "a".repeat(64), mediaType: "text/plain", byteLength: 1 } },
      preview: { kind: "text" }, warnings: [],
    }] });
    act(() => view().suspend("A"));
  };
  open("workbench", "Outline");
  store("First");
  open("workbench", "Diagram");
  store("Second");
  open("skill");
  store("Third");
  open("workbench", "Outline");
  expect(read()?.text).toBe("First");
  expect(read()?.attachments[0]?.part.name).toBe("First.txt");
  act(() => view().resume("A"));
  expect(view().props.draftSource).toBe("skill");
  expect(read()?.text).toBe("Third");
  open("workbench", "Diagram");
  expect(read()?.text).toBe("Second");
  act(() => view().suspend("A"));
  open("chat");
  store("Normal");
  act(() => view().resume("A"));
  expect(view().props.draftSource).toBe("chat");
  expect(read()?.text).toBe("Normal");
  open("workbench", "Diagram");
  expect(read()?.text).toBe("Second");
});

it("创建后从编辑入口不带描述重开工作台，删除重建同名工作台不继承被打断的输入", () => {
  const item = { dir: "A", id: "board", name: "Draft", createdAt: "2026-12-15", updatedAt: "2026-12-15" };
  const h = renderHook(() => useLandingInput(true));
  const view = () => h.result.current;
  const owner = landingOwner("workbench", item.dir);
  act(() => view().prepare("workbench", item.dir, "Build a board.", item));
  const store = view().props.composerDrafts!;
  store.write(owner, { text: "My draft", attachments: [] });
  act(() => view().suspend(item.dir));
  act(() => view().prepare("skill", item.dir));
  act(() => view().suspend(item.dir));
  act(() => view().prepare("workbench", item.dir, undefined, { ...item, updatedAt: "2026-12-16" }));
  expect(view().props.composerDrafts).toBe(store);
  expect(store.read(owner)?.text).toBe("My draft");
  act(() => view().suspend(item.dir));
  act(() => view().prepare("workbench", item.dir, undefined, { ...item, createdAt: "2026-12-17" }));
  expect(view().props.composerDrafts!.read(owner)).toBeNull();
  act(() => view().forgetWorkbench(item));
  act(() => view().resume(item.dir));
  expect(view().props.draftSource).toBe("chat");
  expect(view().props.composerDrafts!.read(owner)).toBeNull();
});
