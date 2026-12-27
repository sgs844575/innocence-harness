import { Check, CirclePlus, LoaderCircle, Pencil, RefreshCw, Trash2 } from "lucide-react";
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
  onFetch,
  onAdd,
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
  onFetch: () => void;
  onAdd: () => void;
  onActivate: (id: string) => void;
  onEditRates: (model: ModelInfo) => void;
  onDelete: (model: ModelInfo) => void;
}): React.JSX.Element {
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-(--color-foreground-strong)">{t("settings.models.list")}</span>
        <div className="flex-1" />
        {canFetch && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {noNewModels && <span role="status" className="text-(--color-muted)">{t("settings.models.fetch.noNew")}</span>}
            {fetching && <span role="status" className="text-(--color-muted)">{t("settings.models.fetching")}</span>}
            <button
              type="button"
              onClick={onFetch}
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
          onClick={onAdd}
          disabled={fetching || busy}
          aria-label={t("settings.models.addModel")}
          title={t("settings.models.addModel")}
          className="grid size-7 place-items-center rounded-md border border-(--color-border) text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) disabled:opacity-45"
        >
          <CirclePlus size={13} />
        </button>
      </div>
      <ul className="scrollbar-thin max-h-[280px] space-y-1.5 overflow-y-auto">
        {models.length === 0 && (
          <li className="rounded-md px-2.5 py-2 text-(--color-faint)">{t("settings.models.emptyModels")}</li>
        )}
        {models.map((model) => {
          const active = activeModelId === model.id;
          const summary = modelRateSummary(t, model);
          return (
            <li key={model.id} className="flex items-center gap-2 rounded-md border border-(--color-border) bg-(--color-surface) px-2.5 py-1.5">
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => onActivate(model.id)}
                  title={model.id}
                  className={`block max-w-full truncate text-left font-mono ${
                    active ? "text-(--color-foreground-strong)" : "text-(--color-muted) hover:text-(--color-foreground)"
                  }`}
                >
                  {model.name ?? model.id}
                </button>
                <div className="truncate text-[11px] text-(--color-faint)" title={summary.title}>{summary.text}</div>
              </div>
              {model.vision && (
                <span className="shrink-0 rounded bg-(--color-surface) px-1 py-0.5 leading-none text-(--color-faint)">
                  {t("settings.models.vision")}
                </span>
              )}
              {model.contextWindow !== undefined && (
                <span className="shrink-0 rounded bg-(--color-surface) px-1 py-0.5 leading-none font-mono text-(--color-faint)">
                  {model.contextWindow >= 1000 ? `${Math.round(model.contextWindow / 1000)}K` : model.contextWindow}
                </span>
              )}
              {active && <Check size={13} className="shrink-0 text-(--color-accent)" />}
              {canEditRates && (
                <button
                  type="button"
                  aria-label={t("settings.models.rates.edit")}
                  title={t("settings.models.rates.editorLabel").replace("{model}", model.id)}
                  disabled={busy}
                  onClick={() => onEditRates(model)}
                  className="shrink-0 rounded p-1 text-(--color-faint) hover:bg-(--color-hover) hover:text-(--color-foreground)"
                >
                  <Pencil size={13} />
                </button>
              )}
              <button
                type="button"
                aria-label={`${t("settings.models.deleteModel")} ${model.id}`}
                title={t("settings.models.deleteModel")}
                onClick={() => onDelete(model)}
                className="shrink-0 rounded p-1 text-(--color-faint) hover:text-(--color-tool-err)"
              >
                <Trash2 size={13} />
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}
