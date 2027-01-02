import type { StorePreview } from "@innocenceharness/attachment-node";
import type { ExecutionScope } from "@innocenceharness/harness-tools";

export type FileWrite = {
  target: string;
  workspaceRoot: string;
  scope: ExecutionScope;
  content: string;
} & ({ source: "write" } | { source: "edit"; previous: string });

export type FinishWrite = (written: boolean) => void | Promise<void>;

export interface FileWriteActivity {
  kind: "writing" | "released" | "busy" | "changed";
  relative: string;
  scope: ExecutionScope;
  owner?: ExecutionScope;
}

/**
 * fs 插件工厂配置：宿主按当次 settings 快照装配（经 PluginFactoryContext
 * settings → 组合根工厂入参）；零配置缺省与设置默认值对齐。
 */
export interface FsPluginConfig {
  /**
   * enhancedFindGrep："auto"（默认）探测外部搜索引擎（rg/ugrep），探测或
   * 执行失败回退纯 Node 扫描；"builtin" 恒走内置 Node 扫描，从不探测
   * 外部引擎（不孵化任何搜索进程）。
   */
  searchEngine?: "auto" | "builtin";
  /** 宿主可将图像或结构化文档预览存入内容库，工具结果只保留引用。 */
  storePreview?: StorePreview;
  /** 写入前观察本次调用，可返回接收写入结果的回调。观察失败不改变工具行为。 */
  observeWrite?: (input: FileWrite) => FinishWrite | void | Promise<FinishWrite | void>;
  /** 跨会话、路由和装配实例共用。只在持有写入权时登记，不持久化。 */
  writeLeases?: Map<string, ExecutionScope>;
  /** 只发本次文件的相对路径和调用身份，不发正文或完整工作区。 */
  writeActivity?: (event: FileWriteActivity) => void;
  /** 仅调用方确认本次装配的写入策略可复核时，才允许用原工具实例核验预演来源。 */
  allowFileChangeRecovery?: boolean;
}
