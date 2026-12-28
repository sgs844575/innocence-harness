import * as Dialog from "@radix-ui/react-dialog";
import { Box, Braces, BrainCircuit, CircleAlert, ListFilter, RotateCcw, Settings2, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ModelEditorAdvanced } from "./ModelEditorAdvanced";
import { ModelEditorBasics, ModelEditorSelection } from "./ModelEditorBasics";
import type { EditorTab } from "./modelEditorState";
import { useModelEditor, type ModelEditorActions } from "./useModelEditor";
import "./modelEditor.css";

interface Props extends ModelEditorActions {
  t: (key: string) => string;
  returnFocus?: HTMLButtonElement;
}

const tabs: EditorTab[] = ["identity", "capabilities", "thinking", "params"];
const importTabs: EditorTab[] = ["select", ...tabs];
const icons = { select: ListFilter, identity: Settings2, capabilities: Box, thinking: BrainCircuit, params: Braces };
const namedFields = ["contextWindow", "maxInput", "maxOutput", "priceInput", "priceCachedInput", "priceOutput"];

function focusField(container: HTMLElement | null, field: string) {
  if (!container) return;
  const marked = Array.from(container.querySelectorAll<HTMLElement>("[data-field]"))
    .find((node) => node.dataset.field === field);
  const control = "input,textarea,button";
  const target = marked?.matches(control) ? marked : marked?.querySelector<HTMLElement>(control);
  target?.focus();
  target?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

export function ModelEditorDialog(props: Props): React.JSX.Element {
  const { mode, profile, model } = props.context;
  return <EditorSession key={JSON.stringify([mode, profile.id, model?.id])} {...props} />;
}

function EditorSession(props: Props): React.JSX.Element {
  const { t, context, returnFocus } = props;
  const { mode, profile, model } = context;
  const [open, setOpen] = useState(true);
  const closing = useRef(false);
  const editor = useModelEditor({ ...props, onClose: () => { closing.current = true; setOpen(false); } });
  const { tab, selected, draft, saving, issue, revision } = editor;
  const root = useRef<HTMLDivElement>(null);
  const opener = useRef(document.activeElement);
  const id = useId();
  const label = (key: string) => t(`settings.models.editor.${key}`);
  const importing = mode === "import";
  const pages = importing ? importTabs : tabs;
  const firstField = importing ? "selection" : mode === "edit" ? "name" : "id";
  const source = mode === "edit" ? model?.source ?? "manual" : "manual";
  const submitLabel = importing ? `${label("import")} (${selected.length})` : label("save");

  // 正常关闭时等退出动效结束再还焦。外部切换目标时，旧窗体不再接管焦点。
  useLayoutEffect(() => () => { closing.current = false; }, []);
  useLayoutEffect(() => {
    if (revision) focusField(root.current, firstField);
  }, [revision, firstField]);
  useLayoutEffect(() => {
    if (!issue) return;
    document.getElementById(`${id}-tab-${issue.tab}`)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    focusField(root.current, issue.field);
  }, [issue, id]);

  function tabKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.nativeEvent.isComposing) return;
    const index = pages.indexOf(tab);
    let next: EditorTab;
    switch (event.key) {
      case "ArrowRight": next = pages[(index + 1) % pages.length]!; break;
      case "ArrowLeft": next = pages[(index + pages.length - 1) % pages.length]!; break;
      case "Home": next = pages[0]!; break;
      case "End": next = pages[pages.length - 1]!; break;
      default: return;
    }
    event.preventDefault();
    editor.setTab(next);
    document.getElementById(`${id}-tab-${next}`)?.focus();
  }

  function renderPage(page: EditorTab) {
    const error = issue?.tab === page ? issue : undefined;
    if (page === "select") return <ModelEditorSelection
      t={t} candidates={editor.candidates} selected={selected} onChange={editor.select} issue={error}
    />;
    if (page === "identity") return <ModelEditorBasics
      t={t} mode={mode} draft={draft} onChange={editor.change} onMatch={editor.match} hint={editor.hint} issue={error}
    />;
    return <ModelEditorAdvanced
      t={t} tab={page} draft={draft} onChange={editor.change} profile={profile} issue={error}
    />;
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) editor.close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-(--color-markdown-table-backdrop)" />
        <Dialog.Content
          ref={root} aria-modal="true" aria-busy={saving}
          className="model-editor modal-in fixed top-1/2 left-1/2 z-50 -translate-x-1/2 -translate-y-1/2"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            focusField(root.current, firstField);
          }}
          onCloseAutoFocus={(event) => {
            if (!closing.current) return;
            closing.current = false;
            props.onClose();
            const target = returnFocus?.isConnected && !returnFocus.disabled ? returnFocus : opener.current;
            if (target instanceof HTMLElement && target.isConnected && !target.matches(":disabled")) {
              event.preventDefault();
              target.focus({ preventScroll: true });
              target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
            }
          }}
          onEscapeKeyDown={(event) => {
            if (saving || event.isComposing || event.keyCode === 229) event.preventDefault();
          }}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
                !event.currentTarget.contains(event.target as Node)) return;
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
              event.preventDefault();
              void editor.save();
            }
          }}
        >
          <header className="model-editor-header flex min-w-0 items-center gap-2">
            <Dialog.Title className="shrink-0 text-(--color-foreground-strong)">{label(mode)}</Dialog.Title>
            <Dialog.Description className="model-editor-note truncate" title={profile.name}>
              {profile.name}
            </Dialog.Description>
            {!importing && <span className="model-editor-tag">{label(source === "fetch" ? "fetched" : source)}</span>}
            <Dialog.Close
              className="model-editor-button model-editor-icon ml-auto" aria-label={label("close")}
              title={label("close")} disabled={saving}
            >
              <X size={15} strokeWidth={1.5} aria-hidden />
            </Dialog.Close>
          </header>
          <div className="model-editor-tabs" role="tablist" aria-label={label(mode)}>
            {pages.map((page) => {
              const Icon = icons[page];
              return <button
                type="button" role="tab" key={page} id={`${id}-tab-${page}`} aria-selected={tab === page}
                aria-controls={`${id}-panel-${page}`} tabIndex={tab === page ? 0 : -1}
                className="model-editor-button" disabled={saving} onKeyDown={tabKey} onClick={() => editor.setTab(page)}
              >
                <Icon size={15} strokeWidth={1.5} aria-hidden />
                {label(importing && page === "identity" ? "defaults" : page)}
              </button>;
            })}
          </div>
          {pages.map((page) => (
            <div
              key={`${revision}-${page}`} role="tabpanel" id={`${id}-panel-${page}`}
              aria-labelledby={`${id}-tab-${page}`} hidden={tab !== page} className="model-editor-panel scrollbar-thin"
            >
              <fieldset className="min-w-0" disabled={saving}>{renderPage(page)}</fieldset>
            </div>
          ))}
          <footer className="model-editor-footer">
            {issue && <div role="alert" id="model-editor-error" className="model-editor-notice">
              <CircleAlert size={15} strokeWidth={1.5} aria-hidden className="text-(--color-tool-err)" />
              <span>
                {issue.modelId && <span className="font-mono">{issue.modelId} · </span>}
                {namedFields.includes(issue.field) && `${label(issue.field)} · `}
                {label(issue.key)}
              </span>
            </div>}
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button" className="model-editor-button model-editor-reset mr-auto" onClick={editor.reset} disabled={saving}
              >
                <RotateCcw size={14} strokeWidth={1.5} aria-hidden />{label("reset")}
              </button>
              <Dialog.Close className="model-editor-button model-editor-soft" disabled={saving}>{label("cancel")}</Dialog.Close>
              <button
                type="button" className="model-editor-button model-editor-primary" data-field="save"
                disabled={saving || editor.waiting || editor.hint === "load" || (importing && !selected.length)}
                onClick={() => void editor.save()}
              >
                {saving ? label("saving") : editor.waiting ? label("load") : submitLabel}
              </button>
            </div>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
