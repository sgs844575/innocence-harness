import { Plus, X } from "lucide-react";
import { RATE_FIELDS, type RateField, type RateValues } from "./modelRates";

const field =
  "w-full rounded-md border border-(--color-border) bg-(--color-surface) px-2.5 py-1.5 outline-none text-(--color-foreground) placeholder:text-(--color-faint) focus:border-(--color-accent)";
const label = "mb-1 block text-(--color-muted)";

export function AddModelRatesFields({
  t,
  rates,
  invalidField,
  onChange,
}: {
  t: (key: string) => string;
  rates: RateValues;
  invalidField: RateField | null;
  onChange: (field: RateField, value: string) => void;
}): React.JSX.Element {
  return (
    <section className="mb-3 rounded-md border border-(--color-hairline) bg-(--color-surface) p-2.5">
      <div className="mb-1 font-medium text-(--color-foreground)">{t("settings.models.dialog.rates")}</div>
      <div className="mb-2 text-xs text-(--color-faint)">{t("settings.models.rates.unit")}</div>
      <div className="space-y-2">
        {RATE_FIELDS.map(({ key, label: rateLabel }) => (
          <label key={key} className="grid grid-cols-[5rem_minmax(0,1fr)] items-center gap-2">
            <span className="text-(--color-muted)">{t(rateLabel)}</span>
            <input
              id={`add-rate-${key}`}
              value={rates[key]}
              onChange={(event) => onChange(key, event.target.value)}
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              placeholder={t("settings.models.rates.unset")}
              aria-label={t(rateLabel)}
              aria-invalid={invalidField === key}
              className={`${field} font-mono ${invalidField === key ? "border-(--color-tool-err)" : ""}`}
            />
          </label>
        ))}
      </div>
      {invalidField && (
        <div role="alert" className="mt-2 text-xs text-(--color-tool-err)">{t("settings.models.rates.invalid")}</div>
      )}
    </section>
  );
}

export function AddModelAdvancedFields({
  t,
  vision,
  video,
  pdf,
  structuredOutput,
  webSearch,
  systemMessage,
  efforts,
  effortDraft,
  paramMapText,
  paramMapError,
  onVision,
  onVideo,
  onPdf,
  onStructuredOutput,
  onWebSearch,
  onSystemMessage,
  onEffortDraft,
  onAddEffort,
  onRemoveEffort,
  onParamMap,
}: {
  t: (key: string) => string;
  vision: boolean;
  video: boolean;
  pdf: boolean;
  structuredOutput: boolean;
  webSearch: boolean;
  systemMessage: boolean;
  efforts: string[];
  effortDraft: string;
  paramMapText: string;
  paramMapError: boolean;
  onVision: (value: boolean) => void;
  onVideo: (value: boolean) => void;
  onPdf: (value: boolean) => void;
  onStructuredOutput: (value: boolean) => void;
  onWebSearch: (value: boolean) => void;
  onSystemMessage: (value: boolean) => void;
  onEffortDraft: (value: string) => void;
  onAddEffort: () => void;
  onRemoveEffort: (level: string) => void;
  onParamMap: (value: string) => void;
}): React.JSX.Element {
  const chipBase =
    "flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-(--color-border) px-2.5 text-(--color-foreground) hover:bg-(--color-hover)";
  const renderChip = (
    key: "image" | "video" | "pdf" | "structuredOutput" | "webSearch" | "systemMessage",
    checked: boolean,
    set: (next: boolean) => void,
  ): React.JSX.Element => (
    <label key={key} className={chipBase}>
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => set(event.target.checked)}
        aria-label={t(`settings.models.dialog.${key}`)}
      />
      {t(`settings.models.dialog.${key}`)}
    </label>
  );

  return (
    <div className="space-y-3 rounded-md border border-(--color-hairline) bg-(--color-surface) p-2.5">
      <div>
        <span className={label}>{t("settings.models.dialog.inputTypes")}</span>
        <div className="flex flex-wrap gap-2">
          <span className="flex h-7 items-center gap-1.5 rounded-md border border-(--color-border) px-2.5 text-(--color-faint)">
            <input type="checkbox" checked readOnly disabled aria-label={t("settings.models.dialog.text")} />
            {t("settings.models.dialog.text")}
          </span>
          {renderChip("image", vision, onVision)}
          {renderChip("video", video, onVideo)}
          {renderChip("pdf", pdf, onPdf)}
        </div>
      </div>
      <div>
        <span className={label}>{t("settings.models.dialog.capabilities")}</span>
        <div className="flex flex-wrap gap-2">
          {renderChip("structuredOutput", structuredOutput, onStructuredOutput)}
          {renderChip("webSearch", webSearch, onWebSearch)}
          {renderChip("systemMessage", systemMessage, onSystemMessage)}
        </div>
      </div>
      <div>
        <span className={label}>{t("settings.models.dialog.reasoningLevels")}</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {efforts.map((level) => (
            <span key={level} className="flex h-7 items-center gap-1 rounded-md border border-(--color-border) px-2 font-mono text-xs text-(--color-foreground)">
              {level}
              <button
                type="button"
                aria-label={`${t("settings.models.dialog.removeLevel")} ${level}`}
                onClick={() => onRemoveEffort(level)}
                className="grid size-4 cursor-pointer place-items-center rounded text-(--color-faint) hover:bg-(--color-hover) hover:text-(--color-foreground)"
              >
                <X size={10} />
              </button>
            </span>
          ))}
          <input
            value={effortDraft}
            onChange={(event) => onEffortDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                onAddEffort();
              }
            }}
            placeholder={t("settings.models.dialog.levelPlaceholder")}
            aria-label={t("settings.models.dialog.reasoningLevels")}
            className="h-7 w-24 rounded-md border border-(--color-border) bg-(--color-popup) px-2 font-mono text-xs outline-none text-(--color-foreground) placeholder:text-(--color-faint) focus:border-(--color-accent)"
          />
          <button
            type="button"
            onClick={onAddEffort}
            disabled={effortDraft.trim() === "" || efforts.includes(effortDraft.trim())}
            aria-label={t("settings.models.dialog.addLevel")}
            title={t("settings.models.dialog.addLevel")}
            className="grid h-7 w-7 cursor-pointer place-items-center rounded-md border border-(--color-border) text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) disabled:cursor-not-allowed disabled:opacity-30"
          >
            <Plus size={12} />
          </button>
        </div>
        <span className="mt-1 block text-xs text-(--color-faint)">{t("settings.models.dialog.reasoningLevels.hint")}</span>
      </div>
      <div>
        <span className={label}>{t("settings.models.dialog.paramMap")}</span>
        <textarea
          value={paramMapText}
          onChange={(event) => onParamMap(event.target.value)}
          placeholder={t("settings.models.dialog.paramMap.placeholder")}
          rows={2}
          aria-label={t("settings.models.dialog.paramMap")}
          spellCheck={false}
          className={`${field} resize-y font-mono text-xs ${paramMapError ? "border-(--color-tool-err)" : ""}`}
        />
        {paramMapError && (
          <span className="mt-1 block text-xs text-(--color-tool-err)" data-testid="param-map-error">
            {t("settings.models.dialog.paramMap.invalid")}
          </span>
        )}
      </div>
    </div>
  );
}
