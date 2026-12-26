import { ProjectRulesList } from "../permissions/ProjectRulesList";

/** 权限与安全：当前会话项目规则的统一入口，加载/撤销由共用清单负责。 */
export function PermissionsPanel({
  t,
  sessionId,
}: {
  t: (key: string) => string;
  sessionId: string;
  workspaceRoot?: string;
}): React.JSX.Element {
  return (
    <div className="mx-auto w-full max-w-[720px] space-y-6">
      <div>
        <h1 className="mb-5 text-[22px] font-bold text-(--color-foreground-strong)">
          {t("settings.section.permissions")}
        </h1>
        <p className="mt-0.5 mb-2.5 text-(--color-muted)">{t("settings.permissions.desc")}</p>
      </div>
      <ProjectRulesList t={t} sessionId={sessionId} />
    </div>
  );
}
