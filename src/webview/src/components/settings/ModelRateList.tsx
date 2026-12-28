import type { RefObject } from "react";
import { Check, CirclePlus, Coins, LoaderCircle, Pencil, RefreshCw, Trash2 } from "lucide-react";
import type { ModelInfo } from "../../../../shared/ipc";
import { modelRateSummary } from "./modelConnectionView";

export function ModelRateList({
  t,
  models,
  activeModelId,
  canEditRates,
  canFetch,
  fetching,
  fetchBlocked,
  noNewModels,
  busy,
  addButton,
  receipt,
  onFetch,
  onAdd,
  onEdit,
  onActivate,
  onEditRates,
  onDelete,
}: {
  t: (key: string) => string;
  models: ModelInfo[];
  activeModelId: string;
  canEditRates: boolean;
  canFetch: boolean;
  fetching: boolean;
  fetchBlocked: boolean;
  noNewModels: boolean;
  busy: boolean;
  addButton: RefObject<HTMLButtonElement | null>;
  receipt?: string;
  onFetch: (trigger: HTMLButtonElement) => void;
  onAdd: (trigger: HTMLButtonElement) => void;
  onEdit: (trigger: HTMLButtonElement, model: ModelInfo) => void;
  onActivate: (id: string) => void;
  onEditRates: (model: ModelInfo) => void;
  onDelete: (trigger: HTMLButtonElement, model: ModelInfo) => void;
}): React.JSX.Element {
  const action = "grid size-7 shrink-0 place-items-center rounded-(--radius-control-sm) text-(--color-muted) hover:bg-(--color-hover) focus-visible:outline-(--color-accent) disabled:opacity-45";
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-(--color-foreground-strong)">{t("settings.models.list")}</span>
        {receipt && <span role="status" className="text-[13px] text-(--color-muted)">{t(`settings.models.editor.${receipt}`)}</span>}
        <div className="flex-1" />
        {canFetch && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {noNewModels && <span role="status" className="text-(--color-muted)">{t("settings.models.fetch.noNew")}</span>}
            {fetching && <span role="status" className="text-(--color-muted)">{t("settings.models.fetching")}</span>}
            <button
              type="button"
              onClick={(event) => onFetch(event.currentTarget)}
              disabled={fetchBlocked}
              title={t("settings.models.fetch")}
              className="flex h-7 items-center gap-1.5 rounded-md border border-(--color-border) px-2 text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) disabled:opacity-45"
            >
              {fetching ? <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" /> : <RefreshCw size={12} />}
              {t("settings.models.fetch")}
            </button>
          </div>
        )}
        <button
          type="button"
          ref={addButton}
          onClick={(event) => onAdd(event.currentTarget)}
          disabled={fetching || busy}
          aria-label={t("settings.models.addModel")}
          title={t("settings.models.addModel")}
          className="grid size-7 place-items-center rounded-md border border-(--color-border) text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) disabled:opacity-45"
        >
          <CirclePlus size={15} strokeWidth={1.5} />
        </button>
      </div>
      <ul className="scrollbar-thin max-h-[280px] space-y-1.5 overflow-y-auto">
        {models.length === 0 && (
          <li className="rounded-md px-2.5 py-2 text-(--color-muted)">{t("settings.models.editor.empty")}</li>
        )}
        {models.map((model) => {
          const active = activeModelId === model.id;
          const summary = modelRateSummary(t, model);
          return (
            <li key={model.id} className="flex min-w-0 items-center gap-1 rounded-(--radius-control-sm) border border-(--color-border) bg-(--color-surface) px-2 py-1.5">
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => onActivate(model.id)}
                  aria-pressed={active}
                  title={model.id}
                  className={`block min-h-6 max-w-full truncate text-left font-mono font-medium hover:underline ${
                    active ? "text-(--color-foreground-strong)" : "text-(--color-muted) hover:text-(--color-foreground)"
                  }`}
                >
                  {model.name ?? model.id}
                </button>
                <div className="truncate text-[12px] text-(--color-muted)" title={summary.title}>{summary.text}</div>
              </div>
              {model.vision && (
                <span className="shrink-0 rounded bg-(--color-surface) px-1.5 py-1 text-[12px] leading-none text-(--color-muted) max-[575px]:hidden">
                  {t("settings.models.editor.image")}
                </span>
              )}
              {model.contextWindow !== undefined && (
                <span className="shrink-0 rounded bg-(--color-surface) px-1.5 py-1 font-mono text-[12px] leading-none text-(--color-muted) max-[575px]:hidden">
                  {model.contextWindow >= 1000 ? `${Math.round(model.contextWindow / 1000)}K` : model.contextWindow}
                </span>
              )}
              {active && <Check size={14} strokeWidth={1.5} className="shrink-0 text-(--color-accent)" />}
              {canEditRates && (
                <button
                  type="button"
                  aria-label={`${t("settings.models.rates.edit")} · ${model.id}`}
                  title={t("settings.models.rates.editorLabel").replace("{model}", model.id)}
                  disabled={busy}
                  onClick={() => onEditRates(model)}
                  className={`${action} hover:text-(--color-foreground)`}
                >
                  <Coins size={15} strokeWidth={1.5} />
                </button>
              )}
              <button
                type="button"
                aria-label={`${t("settings.models.editor.edit")} · ${model.id}`}
                title={`${t("settings.models.editor.edit")} · ${model.id}`}
                onClick={(event) => onEdit(event.currentTarget, model)}
                disabled={busy}
                className={`${action} hover:text-(--color-foreground)`}
              >
                <Pencil size={15} strokeWidth={1.5} />
              </button>
              <button
                type="button"
                aria-label={`${t("settings.models.deleteModel")} ${model.id}`}
                title={t("settings.models.deleteModel")}
                disabled={busy}
                onClick={(event) => onDelete(event.currentTarget, model)}
                className={`${action} hover:text-(--color-tool-err)`}
              >
                <Trash2 size={15} strokeWidth={1.5} />
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}
