import { Braces, CircleAlert, CircleCheck, Eye } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { EditorNotice, type AdvancedFields } from "./ModelEditorControls";
import { parseParameters, updateDraft } from "./modelEditorState";

export function ModelEditorParameters({ t, draft, onChange, issue }: AdvancedFields): React.JSX.Element {
  const text = draft.customParameters;
  const { value, error } = useMemo(() => parseParameters(text), [text]);
  const [preview, setPreview] = useState(false);
  const statusId = useId();
  const previewId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const submitted = issue?.field === "customParameters";
  const status = error ?? (value ? "validJson" : "emptyJson");
  const formatted = () => value ? JSON.stringify(value, null, 2) : "";

  function update(customParameters: string) {
    onChange(updateDraft(draft, { customParameters }));
  }

  return (
    <section className="model-editor-stack">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto font-semibold">{t("custom")}</h3>
        <button type="button" className="model-editor-button model-editor-soft model-editor-small"
          onClick={() => {
            input.current?.focus();
            if (!error) update(formatted());
          }}>
          <Braces size={14} strokeWidth={1.5} aria-hidden />
          {t("formatJson")}
        </button>
        <button type="button" className="model-editor-button model-editor-soft model-editor-small"
          onClick={() => {
            input.current?.focus();
            setPreview(false);
            update("");
          }}>
          {t("clear")}
        </button>
      </div>
      <p className="model-editor-note">{t("jsonNote")}</p>
      <textarea
        ref={input} className="model-editor-input model-editor-json scrollbar-thin font-mono"
        spellCheck={false} autoComplete="off" autoCapitalize="off" aria-label={t("custom")}
        placeholder={t("jsonPlaceholder")} data-field="customParameters" value={text}
        aria-invalid={submitted || Boolean(error)}
        aria-describedby={submitted ? "model-editor-error" : statusId}
        onChange={(event) => update(event.target.value)}
      />
      <div className="grid min-w-0 gap-2">
        <div className="model-editor-small flex min-w-0 items-center gap-2">
          {/* 仅播报类别。提交后由统一错误区播报，参数值与预览不进入提醒。 */}
          <span id={statusId} role={submitted ? undefined : "status"} aria-hidden={submitted}
            className="flex min-w-0 items-center gap-2">
            {error
              ? <CircleAlert size={15} strokeWidth={1.5} aria-hidden className="text-(--color-tool-err)" />
              : <CircleCheck size={15} strokeWidth={1.5} aria-hidden className="text-(--color-tool-ok)" />}
            {t(status)}
          </span>
          {value && <button type="button" className="model-editor-button model-editor-soft ml-auto"
            aria-expanded={preview} aria-controls={preview ? previewId : undefined}
            onClick={() => setPreview((open) => !open)}>
            <Eye size={14} strokeWidth={1.5} aria-hidden />
            {t(preview ? "hidePreview" : "showPreview")}
          </button>}
        </div>
        {preview && value && (
          <pre className="model-editor-preview" id={previewId} aria-label={t("preview")}>{formatted()}</pre>
        )}
      </div>
      <EditorNotice>{t("jsonProtect")}</EditorNotice>
    </section>
  );
}
