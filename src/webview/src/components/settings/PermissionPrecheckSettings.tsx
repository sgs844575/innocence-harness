import { useEffect, useRef, useState } from "react";
import { History } from "lucide-react";
import type { ReactNode } from "react";
import type { HarnessSettings } from "../../../../shared/ipc";
import type { HarnessSettingsPatch } from "../../../../shared/settingsPatch";
import { Switch } from "../ui/Switch";

interface Props {
  t: (key: string) => string;
  settings: HarnessSettings | null;
  onPatchSettings: (patch: HarnessSettingsPatch) => void | Promise<void>;
  switchWrapper?: (control: ReactNode) => ReactNode;
}

/** 签收稿的全局实验开关：宿主回读前保持原状态，失败不暴露底层异常。 */
export function PermissionPrecheckSettings({ t, settings, onPatchSettings, switchWrapper }: Props): React.JSX.Element {
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const enabled = settings?.permissionClassifier === true;
  const unavailable = settings === null;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const toggle = async (next: boolean): Promise<void> => {
    if (savingRef.current || unavailable) return;
    savingRef.current = true;
    setSaving(true);
    setFailed(false);
    try {
      await onPatchSettings({ permissionClassifier: next });
    } catch {
      if (mountedRef.current) setFailed(true);
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const control = (
    <Switch
      checked={enabled}
      onChange={(next) => void toggle(next)}
      label={t("settings.precheck.title")}
      labelledBy="precheck-heading"
      describedBy="precheck-desc precheck-timing"
      busy={saving || unavailable}
      disabled={unavailable || saving}
    />
  );

  return (
    <section aria-labelledby="precheck-heading" className="space-y-6">
      <div className="max-w-[720px] overflow-hidden rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised)">
        <div className="flex items-start gap-(--space-4) p-(--space-4)">
          <div className="min-w-0 flex-1">
            <div id="precheck-heading" className="text-(--color-foreground-strong) font-(--font-weight-medium)">{t("settings.precheck.title")}</div>
            <p id="precheck-desc" className="mt-(--space-1) mb-0 text-(length:--font-size-small) leading-(--line-height-small) text-(--color-muted)">{t("settings.precheck.desc")}</p>
            <div className="mt-(--space-2) text-(length:--font-size-meta) leading-(--line-height-small) text-(--color-muted)">{t("settings.precheck.scope")}</div>
            <div data-state={enabled ? "on" : "off"} className="mt-(--space-2) inline-flex items-center gap-(--space-1) text-(length:--font-size-meta) text-(--color-muted)">
              <span aria-hidden className={`size-(--space-2) rounded-(--radius-pill) ${enabled ? "bg-(--color-tool-ok)" : "bg-(--color-faint)"}`} />
              <span>{t(enabled ? "settings.precheck.state.on" : "settings.precheck.state.off")}</span>
            </div>
            {saving ? <p role="status" className="mt-(--space-2) mb-0 text-(length:--font-size-small) text-(--color-muted)">{t("settings.precheck.saving")}</p> : null}
            {failed ? <p role="alert" className="mt-(--space-2) mb-0 text-(length:--font-size-small) leading-(--line-height-small) text-(--color-tool-err)">{t("settings.precheck.failed")}</p> : null}
          </div>
          <div className="mt-(--space-1) shrink-0">{switchWrapper ? switchWrapper(control) : control}</div>
        </div>
        <div className="flex items-start gap-(--space-2) border-t border-(--color-hairline) px-(--space-4) py-(--space-3) text-(length:--font-size-meta) leading-(--line-height-small) text-(--color-muted)">
          <History aria-hidden className="mt-(--space-1) size-(--icon-size-sm) shrink-0 text-(--color-faint)" />
          <span id="precheck-timing">{t("settings.precheck.timing")}</span>
        </div>
      </div>
    </section>
  );
}
