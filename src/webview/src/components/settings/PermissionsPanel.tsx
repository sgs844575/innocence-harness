import type { HarnessSettings } from "../../../../shared/ipc";
import type { HarnessSettingsPatch } from "../../../../shared/settingsPatch";
import { ProjectRulesList } from "../permissions/ProjectRulesList";
import { PermissionPrecheckSettings } from "./PermissionPrecheckSettings";

/** 权限与安全：全局预审开关与当前会话项目规则的统一入口。 */
export function PermissionsPanel({
  t,
  sessionId,
  settings = null,
  onPatchSettings,
}: {
  t: (key: string) => string;
  sessionId: string;
  workspaceRoot?: string;
  settings?: HarnessSettings | null;
  onPatchSettings?: (patch: HarnessSettingsPatch) => void | Promise<void>;
}): React.JSX.Element {
  return (
    <div className="mx-auto w-full max-w-[720px] space-y-6">
      <div>
        <h1 className="mb-5 text-[22px] font-bold text-(--color-foreground-strong)">
          {t("settings.section.permissions")}
        </h1>
        <p className="mt-0.5 mb-2.5 text-(--color-muted)">{t("settings.permissions.desc")}</p>
      </div>
      <PermissionPrecheckSettings t={t} settings={settings} onPatchSettings={onPatchSettings ?? (() => {})} />
      <ProjectRulesList t={t} sessionId={sessionId} />
    </div>
  );
}
