<p align="center">
  <img src="logo.svg" alt="InnocenceHarness 图标" width="96" height="96" />
</p>

# InnocenceHarness

InnocenceHarness 是一个本地优先、自带密钥、不绑定平台的桌面 AI 编程助手客户端。它把流式会话、工具调用审批、文件与终端操作、技能、子代理和插件放在同一个桌面工作区里。

- 仓库：<https://github.com/sgs844575/innocence-harness>
- 问题反馈：<https://github.com/sgs844575/innocence-harness/issues>
- 作者：[逆流无邪](https://github.com/sgs844575)
- 发布记录：<https://github.com/sgs844575/innocence-harness/releases>
- 许可证：[AGPL-3.0](./LICENSE)
- 安装包：已发布 `v0.1.0` 与 `v0.1.5`，均只有 Windows x64 安装包；其他平台未验证。

## 主要能力

- **会话与工具**：流式显示助手回复、思考与工具调用；需要确认的调用显示审批卡片，可允许一次、会话内允许或拒绝。
- **模型服务**：在设置页管理供应商与模型，API 格式可选 `chat-completions`、`messages`、`responses`、`native-generative`。
- **工作区能力**：内置文件读取、写入、编辑、搜索与 Shell 命令工具；能力插件还提供技能、子代理、MCP、待办等功能。
- **可替换插件**：内核、脊柱服务与能力插件通过 staging 树动态装载；用户插件目录为 `~/.innocence/plugins`。
- **本地会话存档**：会话以 JSONL 文件保存在本地数据根，索引可由会话文件重建。

## 安装与运行

### 已发布安装包

从 [Releases](https://github.com/sgs844575/innocence-harness/releases) 下载 `InnocenceHarnessSetup.exe`。已核对的两个发布版本 `v0.1.0` 与 `v0.1.5` 都只提供 Windows x64 安装包；其他平台未验证。

### 源码运行

需要 Node.js 22 或更高版本、npm 与 Git。

```bash
git clone https://github.com/sgs844575/innocence-harness.git
cd innocence-harness
npm install
npm start
```

`npm start` 会先通过 `prestart` 执行 `npm run build:plugins`，把内核、脊柱服务与能力插件预构建到 `build/dist/resources/`，然后启动桌面应用。

## 首次启动与配置模型

1. 首次启动的引导只配置**界面语言、界面主题、默认权限模式**，可以跳过；模型与 API 密钥稍后在设置中配置。
2. 打开一个工作区，然后在输入框右侧的模型下拉中选择**管理模型**。
3. 添加或选择一个供应商，填写 Base URL、API 格式与 API 密钥，再添加或选择模型。
4. 回到会话，选择权限模式并发送消息。

### 「拉取模型」不等于对话测试

「拉取模型」只请求模型列表接口，因此可以检查端点可达性与模型列表接口授权；它不会发送对话请求，也不代表已经完成真实对话连接测试。

## 权限四档

| 模式 | 真实语义 |
|---|---|
| **变更前确认**（`ask`） | 没有被规则放行的调用都会先询问，包括读取文件。 |
| **自动编辑**（`auto`） | 未命中拒绝规则的调用自动放行，包括命令执行；拒绝规则仍生效。 |
| **计划模式**（`plan`） | 批准前只读。计划呈报不会被允许规则、会话授权或分类器放行，会进入单独批准；拒绝规则仍优先。批准后写操作回到常规权限管线，不会自动放行所有后续改动。 |
| **完全访问**（`full`） | 不再询问，并且不执行拒绝规则。请谨慎使用。 |

资源硬校验在任何档位都先执行；校验失败即拒绝。计划批准不会写成会话授权；每份计划呈报仍单独询问。

## 数据与隐私

- **数据根**：默认是 `~/.innocence`；应用自有的会话、设置、日志、任务与凭据都通过这个根定位。
- **会话历史**：以明文 JSONL 保存在 `~/.innocence/sessions/YYYY/MM/DD/`，包含用户消息、助手消息、完整工具调用参数与工具结果。工具参数可能包含凭据字段，请不要把会话归档当作机密存储。
- **API 密钥**：写入 `~/.innocence/provider-credentials/keys/<uuid>.key`。POSIX 下目录权限为 `0700`、文件为 `0600`；Windows 下通过目录 ACL 限制当前用户。
- **本地诊断跟踪**：默认关闭。开启后只把运行元数据（例如模型名称、工具名称、会话/路由/调用标识、结束原因与 token 用量）输出到主进程控制台；不包含对话正文、系统提示、工具参数或工具结果。诊断 span 不写日志文件，也不上传。
- **导出日志**：把数据根 `logs/` 目录顶层的常规文件平铺复制到用户选择的目录；不递归子目录。诊断 span 不在这个目录中。

## 边界与已知限制

- **没有操作系统级或网络级沙箱**。Shell 命令以当前用户权限和当前进程环境运行，只设置工作目录、超时、取消与进程树终止；不要把工具审批当作系统沙箱。
- **worktree 只是目录隔离**。任务适配层可以创建 detached worktree，但它不限制进程权限或网络访问。
- **设置变更会重建会话**。任何设置变化都会改变路由缓存键；当前会话从下一条消息起重建，已有历史会复制到新会话。
- **计划逐份审批**。审批卡显示计划正文和可选摘要，缺少正文时只能拒绝。拒绝时填写的理由会随本次工具结果发给助手。批准计划后，每次写入仍按常规权限判定。
- **项目权限规则**。绑定项目后，可为范围明确的单文件请求预览规则，确认后保存到该项目的 `.innocence/config.json`。在「设置 → 权限与安全」可查看和逐条撤销。撤销只影响后续调用，其他授权仍有效。
- **MCP 随会话连接**。服务器在会话构建时连接，在会话作用域释放时断开，不是宿主生命周期内的常驻进程。
- **任务审查没有渲染层入口**。仓库保留任务 worktree 适配层，但当前界面没有任务 worktree / hunk 审查工作流，README 不把它作为可用功能介绍。
- **更新器尚未落地**。更新相关设置目前只保存偏好。

## 工作区指令

- 默认指令文件是工作区根目录的 `AGENTS.md`；候选顺序为 `AGENTS.md`、`agents.md`、`AGENT.md`、`agent.md`，只加载第一个非空文件。
- 规则是每个目录只读一个指令文件；当前实现只扫描工作区根目录。旧名 `AGENT.md` 继续兼容。
- 指令在新会话首次发送时注入；会话中途新建或修改的文件，下个新会话才生效。
- 在会话中运行 `/init`，可让助手调研工作区并创建或更新根目录指令文件；已有旧名文件时优先原地更新，不自动改名或删除。

### 插件开关

插件开关不是固定四项。键空间由当前插件清单的 id 派生；项目层配置覆盖用户层设置，核心插件不可关闭。设置页的插件区与 MCP 区是当前配置入口。

## 架构与目录概览

```text
src/main          宿主组合根、生命周期、IPC 与运行时接线
src/preload       渲染层与主进程之间的最小桥接面
src/shared        IPC 通道与共享类型契约
src/webview       桌面 UI
packages/         领域服务、运行时与能力插件
vendor/kernel*    插件内核及其加载、日志等伴随模块
scripts/          构建、staging 与打包脚本
```

内核、脊柱服务与能力插件由 `scripts/build-plugins.mjs` 预构建到 staging 树，宿主在运行时动态装载。每个会话路由使用独立作用域；作用域释放时回卷该路由注册的效果。插件解析先查用户根 `~/.innocence/plugins`，再查内置 staging 根。

## 常用命令

| 命令 | 说明 |
|---|---|
| `npm start` | 开发模式运行；`prestart` 自动预构建插件 |
| `npm run dev` | 开发模式运行；`predev` 自动预构建插件 |
| `npm run build:plugins` | 预构建内核、脊柱服务与能力插件到 staging 树 |
| `npm test` | 运行全仓测试 |
| `npm run typecheck` | 应用侧类型检查 |
| `npm run typecheck:packages` | 各 workspace 包类型检查 |
| `npm run package` | 打包；成功后会自增根 `package.json` 的 patch 版本 |
| `npm run make` | 生成分发安装包 |
| `npm run package:smoke` | 运行打包产物冒烟验收 |

领域行为必须有非 UI 的 Node 测试覆盖，UI 测试只作补充。提交前运行 `npm test`、`npm run typecheck` 与 `npm run typecheck:packages`；完整约束见 [AGENTS.md](./AGENTS.md)。

## 非目标（暂）

本项目当前不把以下内容作为目标：

- 需要平台账号或授权的应用内 PR、issue、审阅闭环；
- 协作平台的触发与派单；
- 云端 agent、托管 relay、远程与移动端；
- 订阅、信用点、企业席位与私有化档位；
- 第一方模型厂商捆绑；
- 通用办公套件。

这些项目进入观察区，不是永久排除。

## 许可证

本项目以 [GNU Affero General Public License v3.0](./LICENSE)（AGPL-3.0）发布。

你可以自由使用、研究、修改和分发本软件；但任何基于本软件的修改版和网络服务分发，
都必须以 AGPL-3.0 向用户开放完整对应源码。

Copyright (C) 2026 逆流无邪
