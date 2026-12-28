import { useRef } from "react";
import type { ProviderProfile } from "../../../../shared/ipc";
import { EditorChip, EditorHeading, EditorNotice, editorField, type AdvancedFields } from "./ModelEditorControls";
import { ModelEditorParameters } from "./ModelEditorParameters";
import { ModelEditorThinking } from "./ModelEditorThinking";
import { isDraftGroupOverridden, restoreDraftGroup, updateDraft, type ModelDraft } from "./modelEditorState";
import type { GroupKey } from "./modelEditorStateGroups";
import "./modelEditorAdvanced.css";

interface Props extends AdvancedFields {
  tab: "capabilities" | "thinking" | "params";
  profile: ProviderProfile;
}

export function ModelEditorAdvanced({ t, tab, draft, onChange, issue }: Props): React.JSX.Element {
  const fields: AdvancedFields = { t: (key) => t(`settings.models.editor.${key}`), draft, onChange, issue };
  if (tab === "thinking") return <ModelEditorThinking {...fields} />;
  if (tab === "params") return <ModelEditorParameters {...fields} />;
  const chatReady = draft.inputModalities.includes("text") && draft.outputModalities.includes("text") &&
    !draft.capabilities.some((key) => key === "embedding" || key === "rerank");
  return (
    <div className="model-editor-stack">
      {GROUPS.map((group) => <CapabilityGroup key={group.field} {...fields} {...group} />)}
      <EditorNotice error={!chatReady}>
        {chatReady ? `${fields.t("direct")} ${fields.t("noMedia")}` : fields.t("noText")}
      </EditorNotice>
      <p className="model-editor-note">{fields.t("capHint")}</p>
    </div>
  );
}

type GroupSpec = {
  [K in GroupKey]: { field: K; title: string; items: readonly ModelDraft[K][number][] }
}[GroupKey];

const GROUPS = [
  { field: "inputModalities", title: "inputs", items: ["text", "image", "audio", "video", "document"] },
  { field: "outputModalities", title: "outputs", items: ["text", "image", "audio", "video"] },
  { field: "capabilities", title: "features",
    items: ["tools", "parallelTools", "reasoning", "streaming", "structuredOutput", "systemMessage"] },
  { field: "nativeCapabilities", title: "native",
    items: ["webSearch", "document", "image", "audio", "video", "tools", "structuredOutput", "reasoning"] },
] as const satisfies readonly GroupSpec[];

const LABELS: Partial<Record<ModelDraft[GroupKey][number], string>> = {
  parallelTools: "parallel", streaming: "stream", structuredOutput: "structured", systemMessage: "system", webSearch: "search",
};

function CapabilityGroup({ field, title, items, t, draft, onChange, issue }: AdvancedFields & GroupSpec): React.JSX.Element {
  const group = useRef<HTMLDivElement>(null);
  const selected: readonly string[] = draft[field];
  const inherited = !isDraftGroupOverridden(draft, field);
  const label = t(title);
  return (
    <section className={`model-editor-stack model-editor-tight ${field === "inputModalities" ? "" : "model-editor-section"}`}>
      <EditorHeading title={label} tag={inherited ? t("presetMode") : selected.length ? undefined : t("clearSet")}
        restore={t("follow")} inherited={inherited}
        onRestore={() => {
          onChange(restoreDraftGroup(draft, field));
          group.current?.querySelector("button")?.focus();
        }}
      />
      <div className="flex flex-wrap gap-2" ref={group} role="group" aria-label={label} {...editorField(field, issue)}>
        {items.map((item) => {
          const pressed = selected.includes(item);
          return (
            <EditorChip key={item} label={t(LABELS[item] ?? item)} pressed={pressed}
              onToggle={() => onChange(updateDraft(draft, {
                [field]: pressed ? selected.filter((value) => value !== item) : [...selected, item],
              }))}
            />
          );
        })}
      </div>
      {field === "nativeCapabilities" && <p className="model-editor-note">{t("nativeNote")}</p>}
    </section>
  );
}
