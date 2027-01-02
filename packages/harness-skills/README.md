# harness-skills — skills spine

`@innocenceharness/harness-skills` 是技能领域脊柱：提供 `Skill` 类型、注册服务与系统提示词索引，
同时承载共享的 `SKILL.md` 文件头解析门禁和纯校验能力。本包不依赖宿主、React 或 Electron。

## 公开 API

| 导出 | 说明 |
|---|---|
| `Skill` / `SkillsPlugin` / `SkillsService` | 技能 SPI、注册服务及服务生命周期；同名注册拒绝覆盖 |
| `buildSkillIndex(skills)` / `appendSkillIndex(prompt, skills)` | 按注册顺序生成描述索引，并按需追加到系统提示词 |
| `parseSkillMarkdown(raw)` | 解析 `---` 包裹的 frontmatter 与正文 → `ParsedSkillFile \| null`；YAML 失败、必填字段缺失或非字符串时返回 `null` |
| `ParsedSkillFile` | `{ name, description, body }`；名称和描述去首尾空白，正文整体 `trim()` |
| `parseSkillFrontmatter(raw)` | 低层解析 → `{ meta, body } \| { failure: "frontmatter-unparseable" }`；区分文件头失败与必填字段缺失；非对象 YAML 归一为空元数据 |
| `SKILL_INVOCATION_RE` / `isSkillInvocable(name)` | 调用语法与名称往返判断，共用单一名称字符类 `[a-zA-Z0-9_-]+` |
| `validateSkillFile({ raw, entryName, kind })` | 返回 `{ facts, diagnostics, loadable }`；`raw: null` 表示不可读文件 |
| `SkillDiagnosticCode` / `SkillDiagnostic` / `SkillFileFacts` | 稳定诊断码、字段、严重度、长度与文件事实类型 |
| `classifySkillTools(tools, facts)` | 逐工具返回 `available` / `missing` / `unverified`；不连接服务、不探测、不改权限 |
| `resolveSkillPriority(layers)` | 层序即注册优先序；每个名称首个 enabled + loadable 行生效，后续行保留为 `shadowed` |
| `SkillLayerEntry` / `ResolvedSkillRow` / `ToolEnvironmentFacts` | 分层条目、解析结果及工具环境事实类型 |

## 校验约束

- **加载结论与格式建议分离**：只有文件头不可解析，或 `name` / `description` 去空白后为空、
  或不是字符串时，`loadable=false`。其余问题一律是 `advice`，不阻止注册。
- 标准名称建议为 `^[a-z0-9-]+$`，长度不超过 64 个码点；描述不超过 1024 个码点。
  旧式下划线、大写名称仍可加载和调用，不改名、不重写文件。
- `guide.index` 这类不能按调用语法往返的名称仍进入索引，但 `invocable=false`。
- 仅 `kind: "directory"` 检查目录名与 `name` 不一致；单文件和命令条目豁免。
- `compatibility` 与 `allowed-tools` 可省略。已声明时前者必须是字符串；后者接受逗号分隔字符串
  或字符串数组，否则给出字段建议。本包不自动安装依赖。
- 工具分类先精确匹配 `knownTools`；`mcp__<server>__<tool>` 或 `<server>/<tool>`
  （斜杠两侧可有空白）且服务在 `declaredServices` 中时为 `unverified`，否则为 `missing`。
  声明仅表示配置存在，不代表连接可用。
- 禁用和阻止加载的条目永远不获胜；禁用高优先项后，下一次解析由后续有效条目接管。
- 行 ID 的命名空间由条目提供方保证唯一（同来源多根应使用不同命名空间）；`id` 仍是复合展示身份，
  `shadowedBy` 指向该唯一 ID，调用方不得从 `id` 反解管理操作参数。
- `SkillLayerEntry.managedId` 是既有启停/删除 IPC 接受的受管目录 ID，`resolveSkillPriority` 原样传递。
  仅项目或用户受管根下直接、非符号链接且名称合法的目录条目存在；单文件、命令及其他来源条目不带此字段。
- 所有条目 ID 和展示路径由调用方提供，应为稳定 ID 与根相对路径；本包不产生绝对宿主路径。

## 测试

```bash
npx vitest run packages/harness-skills
```

`tests/skill-markdown.test.ts` 固定迁移后的解析门禁；`tests/validation.test.ts` 覆盖边界长度、
旧名称、可选字段、工具分类及优先解析。原有索引和注册服务测试保持不变。
