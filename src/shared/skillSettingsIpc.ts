import type { ManagedSkill } from "@innocenceharness/plugin-skills/management";
import type { DiscoveredSkillMirror } from "./ipc";
export type { ManagedSkill };
/** 设置页技能清单中"插件贡献"分组的投影（组标题 = 插件展示名）：只读展示，
 *  技能在会话组装时由生态适配器注册，不落受管理根，故无开关/删除面。 */
export interface PluginSkillGroup {
  id: string;
  title: string;
  skills: { name: string; description: string }[];
}
/** 自包含校验镜像：与技能域诊断结构保持一致，不向渲染层泄漏宿主类型或绝对路径。 */
export interface SkillValidationDiagnostic {
  code: "frontmatter-unparseable" | "name-missing" | "description-missing"
    | "name-not-standard" | "name-too-long" | "description-too-long"
    | "directory-name-mismatch" | "invocation-unmatchable"
    | "compatibility-invalid" | "allowed-tools-invalid";
  field: "frontmatter" | "name" | "description" | "compatibility" | "allowed-tools";
  severity: "error" | "advice";
  length?: number;
  limit?: number;
}
export interface SkillValidationTool {
  name: string;
  availability: "available" | "missing" | "unverified";
}
export interface SkillValidationRow {
  id: string;
  name: string;
  description: string;
  source: "project" | "user" | "file" | "command" | "plugin" | "external" | "builtin";
  pluginId?: string;
  /** 复合行 ID 之外的管理操作 ID；仅受管根下直接、非符号链接的目录条目存在。 */
  managedId?: string;
  file: string;
  enabled: boolean;
  loadable: boolean;
  diagnostics: SkillValidationDiagnostic[];
  compatibility?: string;
  allowedTools?: SkillValidationTool[];
  state: "active" | "shadowed" | "disabled" | "blocked" | "unimported";
  shadowedBy?: string;
}
export interface SkillValidationReport { rows: SkillValidationRow[] }
export interface SkillSettingsApi {
  skillSettingsList(target: string | null): Promise<ManagedSkill[]>;
  skillSettingsEnable(target: string | null, id: string, enabled: boolean): Promise<void>;
  skillSettingsRemove(target: string | null, id: string): Promise<void>;
  skillSettingsDiscover(target: string | null): Promise<DiscoveredSkillMirror[]>;
  skillSettingsImport(target: string | null, source: string): Promise<void>;
  /** 插件贡献技能分组（与作用域无关的全局清单；target 仅保持签名对称）。 */
  skillSettingsPlugins(target: string | null): Promise<PluginSkillGroup[]>;
  skillSettingsValidate(target: string | null): Promise<SkillValidationReport>;
}
export const SkillSettingsChannels = {
  skillSettingsList: "skill-settings:list", skillSettingsEnable: "skill-settings:enable",
  skillSettingsRemove: "skill-settings:remove", skillSettingsDiscover: "skill-settings:discover", skillSettingsImport: "skill-settings:import",
  skillSettingsPlugins: "skill-settings:plugins",
  skillSettingsValidate: "skill-settings:validate",
} as const;
