import type { Ref } from "react";
import { Check, CircleAlert, CircleCheck, LoaderCircle } from "lucide-react";
import type { ModelInfo } from "../../../../shared/ipc";
import { connectionFailureKey, type ModelConnectionView } from "./modelConnectionView";

export function ModelConnectionSection({
  t,
  models,
  targetId,
  pending,
  blocked,
  receipt,
  onSelectTarget,
  buttonRef,
  onTest,
}: {
  t: (key: string) => string;
  models: ModelInfo[];
  targetId: string;
  pending: boolean;
  blocked: boolean;
  receipt: ModelConnectionView | null;
  onSelectTarget: (id: string) => void;
  buttonRef: Ref<HTMLButtonElement>;
  onTest: () => void;
}): React.JSX.Element {
  return (
    <section className="rounded-md border border-(--color-hairline) bg-(--color-surface) p-3" aria-label={t("settings.models.test")}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-(--color-foreground-strong)">{t("settings.models.test")}</span>
        <div className="flex-1" />
        <button
          type="button"
          ref={buttonRef}
          disabled={blocked || models.length === 0}
          onClick={onTest}
          className="flex h-8 items-center gap-1.5 rounded-md bg-(--color-brand) px-3 text-(--color-inverse) transition-opacity duration-(--duration-fast) hover:opacity-80 disabled:opacity-45 motion-reduce:transition-none"
        >
          {pending && <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" />}
          {t(pending ? "settings.models.test.testing" : "settings.models.test")}
        </button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className="text-(--color-muted)">{t("settings.models.test.model")}</span>
        <div role="group" aria-label={t("settings.models.test.model")}
          className="scrollbar-thin flex max-h-36 min-w-0 flex-wrap gap-1.5 overflow-y-auto p-0.5">
          {models.map((model) => (
            <button
              key={model.id}
              type="button"
              title={model.id}
              aria-pressed={model.id === targetId}
              disabled={pending}
              onClick={() => onSelectTarget(model.id)}
              className="flex min-w-0 max-w-full items-center gap-1 rounded-md border border-(--color-border) px-2 py-1 text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) disabled:opacity-45"
            >
              {model.id === targetId && <Check size={12} className="shrink-0 text-(--color-accent)" />}
              <span className="truncate">{model.name ?? model.id}</span>
            </button>
          ))}
        </div>
      </div>
      <p className="mt-2 text-(--color-faint)">{t("settings.models.test.notice")}</p>
      {pending && (
        <div role="status" tabIndex={-1} className="mt-2 text-(--color-muted)">{t("settings.models.test.pending")}</div>
      )}
      {receipt?.kind === "success" && (
        <div role="status" className="mt-2 flex items-start gap-2 rounded-md bg-(--color-surface) p-2 text-(--color-tool-ok)">
          <CircleCheck size={14} className="mt-0.5 shrink-0" />
          <div className="min-w-0">
            <div>{t("settings.models.test.success")}</div>
            <div className="break-all font-mono">{t("settings.models.test.successDetail").replace("{model}", receipt.modelId).replace("{ms}", String(receipt.latencyMs))}</div>
          </div>
        </div>
      )}
      {receipt?.kind === "failure" && (() => {
        const copy = connectionFailureKey(receipt.code);
        const model = models.find((item) => item.id === targetId);
        return (
          <div role="alert" className="mt-2 flex items-start gap-2 rounded-md bg-(--color-surface) p-2 text-(--color-tool-err)">
            <CircleAlert size={14} className="mt-0.5 shrink-0" />
            <div className="min-w-0">
              <div>{t(copy.title)}</div>
              <div>{t(copy.detail).replace("{model}", model?.name ?? model?.id ?? "")}</div>
            </div>
          </div>
        );
      })()}
    </section>
  );
}
