import * as Dialog from "@radix-ui/react-dialog";
import { useId, useRef, useState, type FormEvent } from "react";
import type { ModelInfo, ModelPrices } from "../../../../shared/ipc";
import { initialRateValue, parseRates, RATE_FIELDS, type RateValues } from "./modelRates";

interface Props {
  t: (key: string) => string;
  model: ModelInfo;
  onSave: (prices: ModelPrices) => Promise<void>;
  onClose: () => void;
}

type RateField = (typeof RATE_FIELDS)[number]["key"];

export function ModelRatesDialog({ t, model, onSave, onClose }: Props): React.JSX.Element {
  const titleId = useId();
  const descriptionId = useId();
  const inputId = useId();
  const opener = useRef<HTMLElement | null>(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const [values, setValues] = useState<RateValues>(() => ({
    priceInput: initialRateValue(model.priceInput),
    priceCachedInput: initialRateValue(model.priceCachedInput),
    priceOutput: initialRateValue(model.priceOutput),
  }));
  const [invalidField, setInvalidField] = useState<RateField | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    setSaveFailed(false);
    setInvalidField(null);
    const { prices, invalid } = parseRates(values);
    if (invalid) {
      setInvalidField(invalid);
      document.getElementById(`${inputId}-${invalid}`)?.focus();
      return;
    }
    setSaving(true);
    try {
      await onSave(prices);
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const fieldClass = "h-9 w-full min-w-0 rounded-md border border-(--color-border) bg-(--color-surface) px-2.5 font-mono text-(--color-foreground-strong) outline-none placeholder:text-(--color-faint) focus:border-(--color-accent)";

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-(--color-markdown-table-backdrop)" />
        <Dialog.Content
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target = opener.current;
            if (target?.isConnected) {
              target.focus({ preventScroll: true });
              return;
            }
            const label = t("settings.models.rates.editorLabel").replace("{model}", model.id);
            const fallback = Array.from(document.querySelectorAll<HTMLButtonElement>("button[title]"))
              .find((button) => button.title === label);
            fallback?.focus({ preventScroll: true });
          }}
          className="modal-in fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[min(442px,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-(--radius-pop) border border-(--color-border) bg-(--color-popup) p-5 text-(--color-foreground) shadow-(--shadow-pop) outline-none"
        >
          <form onSubmit={submit} noValidate>
            <div className="mb-3 flex items-start gap-3">
              <Dialog.Title id={titleId} className="text-[16px] font-semibold text-(--color-foreground-strong)">
                {t("settings.models.rates.title")}
              </Dialog.Title>
            </div>
            <code className="block max-w-full font-mono text-[13px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{model.name ?? model.id}</code>
            <Dialog.Description id={descriptionId} className="mt-3 text-(--color-muted)">
              {t("settings.models.rates.hint")}
            </Dialog.Description>
            <div className="mt-2 text-(--color-faint)">{t("settings.models.rates.unit")}</div>

            <div className="mt-4 space-y-3">
              {RATE_FIELDS.map(({ key, label }) => (
                <label key={key} className="grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-3">
                  <span className="text-(--color-muted)">{t(label)}</span>
                  <input
                    id={`${inputId}-${key}`}
                    autoFocus={key === "priceInput"}
                    value={values[key]}
                    onChange={(event) => {
                      const value = event.target.value;
                      setValues((current) => ({ ...current, [key]: value }));
                      if (invalidField === key) setInvalidField(null);
                      if (saveFailed) setSaveFailed(false);
                    }}
                    inputMode="decimal"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t("settings.models.rates.unset")}
                    aria-label={t(label)}
                    aria-invalid={invalidField === key}
                    disabled={saving}
                    className={`${fieldClass} ${invalidField === key ? "border-(--color-tool-err)" : ""}`}
                  />
                </label>
              ))}
            </div>

            {(invalidField !== null || saveFailed) && (
              <div role="alert" className="mt-3 text-(--color-tool-err)">
                {t(saveFailed ? "settings.models.rates.saveFailed" : "settings.models.rates.invalid")}
              </div>
            )}

            <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setValues({ priceInput: "", priceCachedInput: "", priceOutput: "" });
                  setInvalidField(null);
                  setSaveFailed(false);
                }}
                className="h-8 rounded-md border border-(--color-border) px-3 text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) disabled:opacity-45"
              >
                {t("settings.models.rates.clear")}
              </button>
              <Dialog.Close disabled={saving} className="h-8 rounded-md border border-(--color-border) px-3 text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) disabled:opacity-45">
                {t("settings.dialog.cancel")}
              </Dialog.Close>
              <button
                type="submit"
                disabled={saving}
                className="h-8 rounded-md bg-(--color-brand) px-3 text-(--color-inverse) transition-opacity duration-(--duration-fast) hover:opacity-80 disabled:opacity-45 motion-reduce:transition-none"
              >
                {t("settings.models.save")}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
