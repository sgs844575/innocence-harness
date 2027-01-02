export interface RepositorySource {
  url: string;
  ref?: string;
  path?: string;
}
export interface CatalogEntry {
  name: string;
  description: string;
  version?: string;
  category?: string;
  source?: RepositorySource;
  unavailable?: string;
}
export interface Marketplace {
  id: string;
  title: string;
  source: RepositorySource;
  updatedAt: string;
  syncing?: boolean;
  syncError?: string;
  entries: CatalogEntry[];
}
export interface ManifestSelectionInfo {
  chosen: string;
  candidates: string[];
  ignored: string[];
}
export interface LoadableComponent {
  kind: "skill" | "command" | "runtime" | "mcpServers" | "agents" | "hooks" | "lspServers";
  /** 相对于包根的展示路径；聚合能力使用空字符串。 */
  file: string;
  invocation?: string;
}
export interface SkippedComponent {
  kind: string;
  file?: string;
  reason: "frontmatter-unparseable" | "required-empty" | "name-collision"
    | "unsupported-declaration" | "unsafe-path" | "missing-component" | "invalid-config";
}
export type InstallBlockReason = "no-components" | "required-dependency" | "unsafe-path";
export interface PluginMetadata {
  name: string;
  title: string;
  description: string;
  version: string;
  format: "native" | "bundle";
  components: string[];
  unsupported: string[];
  installable: boolean;
  manifest?: ManifestSelectionInfo;
  loadable?: LoadableComponent[];
  skipped?: SkippedComponent[];
  blocked?: InstallBlockReason;
}
export interface InstalledPlugin extends PluginMetadata {
  id: string;
  source: RepositorySource;
  commit: string;
  installedAt: string;
}
export interface InstallPreview extends PluginMetadata {
  token: string;
  id: string;
  source: RepositorySource;
  commit: string;
  replacing: boolean;
}
export interface CatalogSnapshot {
  markets: Marketplace[];
  installed: InstalledPlugin[];
}
/** 一次宿主收集的快照；各插件只查自己的排除视图，不再重复扫描环境。 */
export interface SkillEnvironmentSnapshot {
  all: readonly string[];
  byPlugin: Readonly<Record<string, readonly string[]>>;
}
export interface SkillEnvironmentPorts {
  /** 一次收集完整环境及逐插件排除视图，目录包在快照或预览期间只调用一次。 */
  environmentSkillSnapshot?(): Promise<SkillEnvironmentSnapshot>;
  /** 兼容未升级的宿主：按插件返回排除视图；目录包在没有快照端口时沿用旧行为。 */
  environmentSkillNames?(pluginId?: string): Promise<readonly string[]>;
}
export interface CatalogService {
  snapshot(): Promise<CatalogSnapshot>;
  addMarket(source: RepositorySource): Promise<void>;
  refreshMarket(id: string): Promise<void>;
  removeMarket(id: string): Promise<void>;
  preview(source: RepositorySource): Promise<InstallPreview>;
  install(token: string): Promise<void>;
  discard(token: string): Promise<void>;
  uninstall(id: string): Promise<void>;
  dispose(): Promise<void>;
}
