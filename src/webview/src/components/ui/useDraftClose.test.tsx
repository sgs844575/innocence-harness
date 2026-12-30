// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useDraftClose } from "./useDraftClose";

function setup() {
  let request!: (id: number) => void;
  const off = vi.fn();
  const watch = vi.fn(async (_active: boolean) => {});
  const confirm = vi.fn(async (_id: number) => {});
  const listen = vi.fn((cb: (id: number) => void) => { request = cb; return off; });
  vi.stubGlobal("innocencecode", {
    watchAutomationDraft: watch, onAutomationCloseRequested: listen, confirmAutomationClose: confirm,
  });
  return { off, watch, confirm, listen, request: (id: number) => request(id) };
}

function Guard({ layer, ask }: { layer: number; ask: (proceed: () => void) => void }) {
  useDraftClose(true, ask, layer);
  return null;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("预算、作业及编辑器共用一个关闭请求，每层接力确认，不会在第一层决定前直接关闭", () => {
  const api = setup();
  const job = vi.fn<(next: () => void) => void>();
  const budget = vi.fn<(next: () => void) => void>();
  const editor = vi.fn<(next: () => void) => void>();
  const renderLayers = (depth: number) => <>
    <Guard layer={0} ask={editor} />
    {depth >= 2 && <Guard layer={2} ask={budget} />}
    {depth >= 1 && <Guard layer={1} ask={job} />}
  </>;
  const view = render(renderLayers(2));
  expect(api.listen).toHaveBeenCalledOnce();
  expect(api.watch).toHaveBeenCalledExactlyOnceWith(true);
  api.request(15);
  expect(budget).toHaveBeenCalledOnce();
  expect(job).not.toHaveBeenCalled();
  budget.mock.calls[0][0]();
  budget.mock.calls[0][0]();
  expect(job).toHaveBeenCalledOnce();
  view.rerender(renderLayers(1));
  job.mock.calls[0][0]();
  view.rerender(renderLayers(0));
  expect(editor).toHaveBeenCalledOnce();
  expect(api.confirm).not.toHaveBeenCalled();
  editor.mock.calls[0][0]();
  expect(api.confirm).toHaveBeenCalledExactlyOnceWith(15);
  view.unmount();
  expect(api.watch.mock.calls).toEqual([[true], [false]]);
  expect(api.off).toHaveBeenCalledOnce();
});

it("新草稿出现后或者原窗口卸载时，前一次关闭确认不能沿用", () => {
  const api = setup();
  let old!: () => void;
  const original = <Guard layer={0} ask={next => { old = next; }} />;
  const view = render(<>{original}</>);
  api.request(1);
  view.rerender(<>{original}<Guard layer={1} ask={vi.fn()} /></>);
  old();
  expect(api.confirm).not.toHaveBeenCalled();
  view.unmount();
  old();
  expect(api.confirm).not.toHaveBeenCalled();
});
