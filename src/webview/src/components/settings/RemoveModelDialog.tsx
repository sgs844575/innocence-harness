import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { useRef, useState, type RefObject } from "react";
import type { ModelInfo, ProviderProfile } from "../../../../shared/ipc";
import type { ModelConfigurationMutation } from "../../../../shared/settingsPatch";

interface Props {
  t: (key: string) => string;
  profile: ProviderProfile;
  remove: ModelInfo;
  returnFocus: HTMLButtonElement;
  addButton: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onSave: (mutation: ModelConfigurationMutation) => Promise<void>;
}

export function RemoveModelDialog({ t, profile, remove, returnFocus, addButton, onClose, onSave }: Props) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(true);
  const removed = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const label = (key: string) => t(`settings.models.editor.${key}`);

  async function confirm() {
    if (pending) return;
    setPending(true);
    setFailed(false);
    try {
      await onSave({ op: "remove", profileId: profile.id, modelId: remove.id });
      removed.current = true;
      setOpen(false);
    } catch {
      setPending(false);
      setFailed(true);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={(value) => { if (!pending) setOpen(value); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-(--color-markdown-table-backdrop)" />
        <Dialog.Content
          className="modal-in fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[min(440px,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-(--radius-pop) border border-(--color-border) bg-(--color-popup) text-sm text-(--color-foreground) shadow-(--shadow-pop) outline-none"
          onOpenAutoFocus={(event) => { event.preventDefault(); cancel.current?.focus(); }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target = removed.current || !returnFocus.isConnected ? addButton.current : returnFocus;
            target?.focus({ preventScroll: true });
            target?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
            onClose();
          }}
        >
          <header className="flex items-center gap-2 px-6 pt-4 pb-3 max-[575px]:px-4">
            <Dialog.Title className="shrink-0 text-[18px] font-semibold text-(--color-foreground-strong)">
              {label("delete")}
            </Dialog.Title>
            <span className="min-w-0 flex-1 truncate text-[13px] text-(--color-muted)" title={profile.name}>{profile.name}</span>
            <Dialog.Close aria-label={label("close")} disabled={pending}
              className="grid size-7 shrink-0 place-items-center rounded-(--radius-control-sm) text-(--color-muted) hover:bg-(--color-hover)">
              <X size={16} strokeWidth={1.5} />
            </Dialog.Close>
          </header>
          <div className="space-y-3 px-6 pt-2 pb-5 max-[575px]:px-4">
            <Dialog.Description className="text-(--color-muted)">{label("confirmDelete")}</Dialog.Description>
            <code className="block font-mono break-all">{remove.id}</code>
          </div>
          <footer className="space-y-2 border-t border-(--color-border) px-6 py-3 max-[575px]:px-4">
            {failed && <div role="alert" className="text-(--color-tool-err)">{label("removeFailed")}</div>}
            <div className="flex justify-end gap-2">
              <Dialog.Close ref={cancel} disabled={pending}
                className="h-9 rounded-(--radius-control-sm) border border-(--color-border) px-3 hover:bg-(--color-hover)">
                {label("cancel")}
              </Dialog.Close>
              <button type="button" onClick={confirm} disabled={pending}
                className="h-9 rounded-(--radius-control-sm) bg-(--color-brand) px-3 font-medium text-(--color-inverse) disabled:opacity-45">
                {label(pending ? "saving" : "remove")}
              </button>
            </div>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
