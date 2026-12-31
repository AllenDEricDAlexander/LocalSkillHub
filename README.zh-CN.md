# LocalSkillHub

<p align="center">
  <img src="public/mark.svg" alt="LocalSkillHub" width="72" height="72">
</p>

<p align="center">
  <a href="https://github.com/AllenDEricDAlexander/LocalSkillHub/actions/workflows/check.yml"><img src="https://img.shields.io/github/actions/workflow/status/AllenDEricDAlexander/LocalSkillHub/check.yml?branch=main&amp;label=CI" alt="CI 状态"></a>
  <a href="https://github.com/AllenDEricDAlexander/LocalSkillHub/releases"><img src="https://img.shields.io/github/v/release/AllenDEricDAlexander/LocalSkillHub" alt="最新版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/AllenDEricDAlexander/LocalSkillHub" alt="MIT 许可证"></a>
</p>

[English](README.md) | 简体中文

基于纯 Rust + Tauri 2 的原生桌面应用与无窗口 CLI，统一管理面向 15 个 AI 工具的 Skill、Subagent、MCP、Plugin 与默认提示词。

LocalSkillHub 将 Skill（`SKILL.md` 目录）、跨工具 Subagent（`.md` / `.agent.md` Markdown + YAML Frontmatter 或 Codex `.toml`）、MCP 服务定义（`library/mcp/`）、Plugin 扩展包（`library/plugin/`）与各工具默认提示词（`library/prompts/`）存放在纯本地或独立 Git 资源库（例如个人维护的 `MyHub`）中，通过原生目录选择窗口绑定项目根目录，统一分发到 **15 个 AI 开发工具**。日常使用无需启动后台守护进程、浏览器、Python 运行时或本地 HTTP 服务。

本源码仓库在 `library/` 下自带一套 `obra/superpowers`（15 个 Skill）作为开箱示例，并在 [`skills/localskillhub/`](skills/localskillhub/SKILL.md) 提供官方 AI CLI 操作 Skill，方便你的个人资源库通过上游拉取纳管。桌面端界面内置 **6 种语言**（`zh`、`en`、`fr`、`ru`、`es`、`ar`，含阿拉伯语完整 RTL 从右向左布局），调用统计结合 **15 工具可选 Hook 监控（`#/hooks`）**、离线会话日志补齐以及启动/窗口聚焦自动刷新。

## 功能特性

- **单一资源库归属与无 Git 本地初始化**：将 Skill、Subagent、MCP 服务、Plugin 与默认提示词集中存放在 Git 仓库或纯本地资源库（`localskillhub init`，含 `library/` 与按需生成的 `targets/`），支持默认脱敏的单文件 `.zip` 离线迁移包导出、预览与合并导入（`export` / `import-bundle`）。
- **面向 15 工具的 7 种方言 Subagent 投影**：支持以 Markdown + YAML Frontmatter（`.md` / `.agent.md`）或 Codex `.toml` 双格式编写和导入 Subagent，UI 内实时预览 **7 种目标方言**（`Codex`、`Claude`、`Gemini`、`Antigravity` 自动合成 `localskillhub-agents` 插件、`OpenCode`、`Copilot` 与通用 `.md`），并自动跨 15 个工具映射只读沙箱策略。
- **两步式显式符号链接分发、安全接管与回滚**：支持全局及项目级分配（含整组动态订阅），先预览 `create` / `relink` / `remove` / `adopt` / `conflict` 链接计划，接管已有安装前自动备份至 `.local/backups/`，可回滚操作记录于 `.local/state.sqlite`，并对共用 `.agents/skills` 的工具共享同一条物理软链接。
- **MCP、Plugin 与默认提示词三大工作台**：
  - **MCP 工作台**：服务定义保存在 `library/mcp/`，密钥隔离存储于 `.local/mcp-secrets.toml`（`0600` 权限），支持跨 **5 类配置文件结构**（标准 JSON `mcpServers`、Gemini JSON、OpenCode JSON `mcp`、Codex TOML `mcp_servers`、Hermes YAML）无损增量合并。
  - **Plugin 工作台**：支持 **9 种插件/扩展格式**（`Antigravity`、`Claude`、`Codex` `.codex-plugin/plugin.json`、`Gemini`、`OpenCode`、`OpenClaw`、`Hermes`、`Pi` / `omp` 与通用插件包），提供带按工具筛选胶囊的多工具扫描发现弹窗（`plugin_scan`）与符号链接分发。
  - **默认提示词工作台**：按工具独立管理全局与项目级默认指令文件（`CLAUDE.md`、`AGENTS.md`、`GEMINI.md`、`GROK.md`、`copilot-instructions.md`），内置明文密钥与私钥泄露拦截。
- **全局拖拽排序与工具显隐控制**：支持通过拖拽或 `order` CLI 调整工具、资源分组、Skill/Subagent、MCP 服务与 Plugin 的全局显示顺序，并通过 `targets/order.toml`（`hidden_tools`）隐藏不常用工具。
- **15 工具 Hook 调用监控与上游跟踪**：支持在 `#/hooks` 为全部 15 个工具按需绑定 fail-open 调用监控 Hook，配合离线会话补齐与启动/聚焦自动刷新；同时支持跟踪公开 GitHub 仓库（兼容 SHA-1 40 位与 SHA-256 64 位对象格式）及 [SkillHub](https://skillhub.cn/install/skillhub.md) 包，按内容哈希比对并备份至 `.local/upstream-backups/`。
- **6 语言界面（含 RTL）与 65 项无窗口 CLI 操作**：支持 `zh`、`en`、`fr`、`ru`、`es`、`ar`（RTL）实时切换；无窗口 Rust CLI 与桌面端共享引擎和 `.local/workspace.lock`，默认输出 UTF-8 JSON，完整覆盖全部 **65 项强类型操作（其中 `16` 项只读）**，并提供受限范围 Git 同步（仅发布 `library/` 与 `targets/`、`--ff-only` 快进拉取、按硬件 MAC 记忆 `targets/devices.toml`）。

## 项目状态

> [!IMPORTANT]
> LocalSkillHub 当前版本为 `v0.2.2`（Beta 阶段）。核心流程已在 CI 中通过 macOS、Windows 与 Linux 三平台验证，但 `v1.0.0` 前 CLI Schema 与本地存储格式仍可能随次版本演进。所有符号链接变更均需用户预览确认后才会执行。

## 目录

- [快速开始](#快速开始)
- [环境要求](#环境要求)
- [安装](#安装)
- [配置](#配置)
- [使用方法](#使用方法)
- [支持的工具](#支持的工具)
- [项目结构](#项目结构)
- [架构](#架构)
- [测试与验证](#测试与验证)
- [构建与发布](#构建与发布)
- [兼容性](#兼容性)
- [安全](#安全)
- [常见问题](#常见问题)
- [贡献指南](#贡献指南)
- [维护者](#维护者)
- [许可证](#许可证)

## 快速开始

### 前置条件

- Git（纯本地资源库可通过 `localskillhub init` 免 Git 初始化；克隆仓库或使用内置 Git 同步时需要）
- 如需从源码构建：Node.js `>= 22.12.0`（带 npm）与稳定版 Rust `>= 1.92`
- Windows 用户：需开启开发者模式（或使用具备创建符号链接权限的账户），并确保已安装 WebView2

### 1. 获取安装包或克隆源码仓库

从 [GitHub Releases](https://github.com/AllenDEricDAlexander/LocalSkillHub/releases) 下载对应平台安装包，或克隆源码仓库直接体验无窗口 CLI：

```sh
git clone https://github.com/AllenDEricDAlexander/LocalSkillHub.git
cd LocalSkillHub
```

### 2. 使用 CLI 验证示例资源库

通过仓库根目录脚本读取内置的 `obra/superpowers` 示例资源库（不会打开桌面窗口）：

```sh
./localskillhub list --ids-only
```

预期返回：

```json
{"count":15,"ids":["skill/brainstorming","skill/diagnosing-superpowers","skill/dispatching-parallel-agents","skill/executing-plans","skill/finishing-a-development-branch","skill/receiving-code-review","skill/requesting-code-review","skill/subagent-driven-development","skill/systematic-debugging","skill/test-driven-development","skill/using-git-worktrees","skill/using-superpowers","skill/verification-before-completion","skill/writing-plans","skill/writing-skills"],"issues":[]}
```

### 3. 在桌面应用中打开或初始化资源库

1. 启动 **LocalSkillHub**（可通过顶栏语言切换器在 `zh`、`en`、`fr`、`ru`、`es`、`ar` 6 种界面语言间即时切换）。
2. 选择包含 `library/` 目录的现有资源库（例如你的 `MyHub` 仓库或本仓库），直接新建免 Git 纯本地资源库，或从 `.zip` 迁移包一键恢复。应用会记住该位置，下次直接打开。
3. 在「本机设置」核对各工具路径与显隐顺序后，继续阅读[使用方法](#使用方法)。

## 环境要求

### 终端用户（预编译安装包）

| 依赖 | 最低版本 | 推荐版本 | 说明 |
| --- | --- | --- | --- |
| macOS | 12.0 | 最新稳定版 | 分别提供 `aarch64`（Apple Silicon）与 `x86_64`（Intel）DMG |
| Windows | Windows 10 x64 | Windows 11 x64 | 需 WebView2 与开发者模式（或符号链接权限） |
| Linux | x86_64（WebKitGTK 4.1） | Ubuntu 22.04+ / Fedora | `.deb` 与 `.rpm` 自动处理桌面依赖 |
| Git | 2.x | 最新稳定版 | 仅内置 Git 同步与远端凭证时需要 |

### 源码构建

| 依赖 | 最低版本 | 说明 |
| --- | --- | --- |
| Node.js | `22.12.0` | 由 `package.json`（`engines.node`）约束 |
| Rust（稳定版） | `1.92` | 由 `src-tauri/Cargo.toml`（`rust-version`）约束 |
| Tauri 2 系统依赖 | 当前稳定版 | 参考 [Tauri 2 环境要求](https://v2.tauri.app/start/prerequisites/)（macOS CLT、Windows MSVC Build Tools、Linux WebKitGTK 包） |

## 安装

### 预编译安装包

前往 [GitHub Releases](https://github.com/AllenDEricDAlexander/LocalSkillHub/releases) 下载对应平台安装包，并对照随附的 `SHA256SUMS` 校验完整性：

| 平台 | 制品文件名 | 安装步骤 |
| --- | --- | --- |
| macOS（Apple Silicon） | `LocalSkillHub_vX.Y.Z_aarch64.dmg` | 打开 DMG，将 `LocalSkillHub.app` 拖入 `Applications`（已有旧版时选「替换」），推出映像后启动。 |
| macOS（Intel） | `LocalSkillHub_vX.Y.Z_x86_64.dmg` | 与 Apple Silicon 步骤相同。 |
| Windows（x64） | `LocalSkillHub_vX.Y.Z_windows_x64-setup.exe` | 运行安装器安装到当前用户，再从开始菜单启动。 |
| Linux（Debian/Ubuntu） | `LocalSkillHub_vX.Y.Z_linux_amd64.deb` | 执行 `sudo apt install ./LocalSkillHub_vX.Y.Z_linux_amd64.deb`。 |
| Linux（Fedora/RHEL） | `LocalSkillHub_vX.Y.Z_linux_x86_64.rpm` | 执行 `sudo dnf install ./LocalSkillHub_vX.Y.Z_linux_x86_64.rpm`。 |

### 从源码构建

```sh
git clone https://github.com/AllenDEricDAlexander/LocalSkillHub.git
cd LocalSkillHub
npm ci
npm run tauri dev                  # 启动开发窗口
npm run tauri build                # 构建当前平台原生安装包
./scripts/build-install-macos.sh   # macOS：构建并原子覆盖安装到 /Applications
```

## 配置

### 资源库根目录解析优先级

调用 CLI 时，LocalSkillHub 按以下顺序解析资源库根目录：

1. 显式参数 `--root /path/to/MyHub`（不会覆盖桌面端记住的工作区）；
2. 环境变量 `LOCALSKILLHUB_ROOT`；
3. 桌面端记忆文件 `workspace.json`（`app.localskillhub.desktop/workspace.json`，仅通过已安装桌面二进制的 `cli` 子命令调用时读取）；
4. 源码仓库根目录（通过 `./localskillhub` 且未传 `--root` 或 `LOCALSKILLHUB_ROOT` 时生效）。

### 环境变量

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `LOCALSKILLHUB_ROOT` | 否 | 桌面端当前工作区 / 源码仓库 | 覆盖 CLI 操作的目标资源库根目录 |
| `LOCALSKILLHUB_INSTALL_DIR` | 否 | `/Applications` | 指定 `./scripts/build-install-macos.sh` 的安装目录 |
| 各工具路径覆盖变量 | 否 | 工具默认路径 | 支持 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`GEMINI_CLI_HOME`、`GROK_HOME`、`XDG_CONFIG_HOME`、`OPENCLAW_STATE_DIR`、`HERMES_HOME`、`PI_CODING_AGENT_DIR`、`MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR`、`MINIMAX_PROFILE`、`DSH_HOME`、`PI_CONFIG_DIR`、`OMP_PROFILE` / `PI_PROFILE`、`COPILOT_HOME`。详见 [docs/tool-paths.md](docs/tool-paths.md)。 |

### 资源库目录布局

个人资源库仅需包含 `library/` 目录即可打开（也可由 `localskillhub init` 或桌面端向导自动初始化）。`targets/` 会在保存分配、全局排序、项目或设备路径时按需生成，`.local/` 为 Git 忽略的本机状态：

```text
MyHub/
├── library/                    # 受管 Skill、Subagent（.md/.toml）、MCP（mcp/）、Plugin（plugin/）、默认提示词（prompts/）与 tags.toml
├── targets/                    # 按需生成：global.toml、devices.toml、order.toml、mcp.toml、plugins.toml、projects/*.toml
└── .local/                     # Git 忽略：workspace.lock、state.sqlite、usage.sqlite、mcp-secrets.toml（0600）、rendered-agents/、backups/
```

## 使用方法

### 桌面端首次使用流程

1. **本机设置**：确认常用开发工具（支持全局拖拽排序或通过 `targets/order.toml` 隐藏不常用工具），核对全局配置根目录、项目相对目录及共享目录提示。
2. **资源库**：从模板新建 Skill 或双格式 Subagent（`.md` Markdown + YAML Frontmatter 或 Codex `.toml`，支持 7 种目标方言实时预览），或选择含 `SKILL.md` 的目录、Subagent `.md` / `.agent.md` / `.toml` 文件或父级目录进行批量扫描导入，原件保持不变。
   - 快捷键：`⌘F` / `Ctrl+F` 搜索，`⌘R` / `Ctrl+R` 刷新工作区。
3. **生态工作台（`MCP` / `Plugin` / `默认提示词`）**：
   - **MCP**：扫描本机现有配置，将敏感凭证隔离写入 `.local/mcp-secrets.toml`（`0600`），并跨 5 类配置文件结构无损合并已分配服务。
   - **Plugin**：从 9 种格式模板新建，或通过带按工具筛选胶囊的多工具扫描弹窗（`plugin_scan`）导入扩展包，再通过符号链接分发。
   - **默认提示词**：编辑或导入各工具全局与项目级指令文件（`CLAUDE.md`、`AGENTS.md`、`GEMINI.md`、`GROK.md`、`copilot-instructions.md`），自动拦截明文密钥泄露。
4. **全局分配与项目管理**：选择工具并勾选分组（支持开启整组自动纳入订阅）或逐项选择。需要项目级分配时，先创建项目并绑定本机根目录。
5. **预览并同步链接**：逐项核对目标路径、源路径及操作类型（`create`、`relink`、`remove`、`adopt`、`conflict`），确认后执行。
6. **Hook 绑定、统计分析、同步迁移与操作记录（`#/hooks` / `统计分析` / `数据同步与迁移` / `操作记录`）**：按需绑定 15 工具调用监控 Hook，查看启动/聚焦自动刷新的统计面板（含离线会话补齐），通过 Git 同步或导出/合并默认脱敏的 `.zip` 迁移包，并支持从 `.local/backups/` 回滚历史操作。

> [!NOTE]
> 接管已有安装时，原件会整体移入 `.local/backups/` 后再建立软链接。跨磁盘移动、内容或权限不一致、存在未识别额外文件时均保留原状并报告冲突。

### 整理资源与上游跟踪

- 按「全部来源」「本地维护」「跟踪上游」切换视图筛选。
- 支持从公开 GitHub 仓库（同时兼容 SHA-1 40 位与 SHA-256 64 位对象格式）和 [SkillHub](https://skillhub.cn/install/skillhub.md) 包（`slug` 或 `@namespace/slug`）导入资源。
- 检查更新基于实际文件内容哈希比对，拉取前自动将旧文件与元数据备份至 `.local/upstream-backups/`。
- 支持原地将上游资源转为本地维护，或切换到个人 GitHub Fork，已生效的软链接路径保持不变。

### 无窗口 CLI 与 AI 协作

桌面安装包内置无窗口 CLI（`cli` 子命令），源码仓库根目录亦提供 `./localskillhub` 启动脚本。除 `--help` 外，成功结果在 `stdout` 输出单个 UTF-8 JSON 值，错误在 `stderr` 输出 `{"error": "..."}`。

```sh
# 已安装的桌面应用（macOS 示例，自动读取桌面端选中的资源库如 MyHub）
LSH="/Applications/LocalSkillHub.app/Contents/MacOS/localskillhub"
"$LSH" cli groups
"$LSH" cli list --local --ids-only

# 源码仓库启动脚本（未传 --root 时默认指向仓库内置示例库）
./localskillhub groups
./localskillhub create skill release-notes --group "研发" --category "研发工具" --file ./SKILL.md
./localskillhub create agent reviewer --group "研发" --file ./reviewer.md
./localskillhub assign --group "研发" --tool claude --dry-run
./localskillhub plan --pretty
./localskillhub apply --revision "<revision>" --key "<key>"

# 免 Git 本地初始化、默认脱敏 .zip 迁移包、三大工作台、Hook 与全局排序
./localskillhub init ~/MyHub
./localskillhub export ./backup.zip
./localskillhub mcp status --target global
./localskillhub plugin scan --target global
./localskillhub prompt status --target global
./localskillhub hook status
./localskillhub order status

# 查看并调用全部 65 项强类型桌面操作（其中 16 项为只读）
./localskillhub schema
./localskillhub call git_status
```

退出码说明：`0` 执行完成（仍需检查 `issues` / `skipped` / `errors`）；`1` 部分失败（`stdout` 保留已完成结果）；`2` 参数或校验错误。完整参数示例参见 [docs/cli.md](docs/cli.md) 与官方 Skill [`skills/localskillhub/SKILL.md`](skills/localskillhub/SKILL.md)。

## 支持的工具

LocalSkillHub 支持向以下 **15 个 AI 开发工具**统一管理并分发 Skill、Subagent（自动投影为 **7 种原生方言**）、MCP 服务、Plugin、默认提示词与调用监控 Hook：

Codex、Claude Code、Gemini CLI、Grok、OpenCode、OpenClaw、Hermes、Pi、MiniMax Code、Kimi Code、DeepSeek Harness、agy（Antigravity）、omp（oh-my-pi）、Copilot CLI 和 WorkBuddy。

各工具默认全局目录、项目目录、环境变量覆盖项及客户端软链接加载条件见 [docs/tool-paths.md](docs/tool-paths.md)。

## 项目结构

```text
.
├── src/                  # React + TypeScript 前端，按领域分包
│   ├── app/              # 应用外壳、Hash 路由、启动自动同步与主题切换
│   ├── assignments/      # 全局与项目级分配矩阵及链接计划预览
│   ├── components/       # 通用弹窗、全局排序对话框与无障碍基础组件
│   ├── ecosystem/        # MCP、Plugin 与默认提示词三大工作台
│   ├── hooks/            # 15 工具 Hook 调用监控工作台（#/hooks）
│   ├── i18n/             # 6 语言词典（zh、en、fr、ru、es、ar）与 RTL 布局切换
│   ├── library/          # Skill 与双格式 Subagent 资源库及 7 种方言实时预览
│   ├── management/       # Git 同步、.zip 迁移包、操作记录与本机设置
│   ├── platform/         # Tauri IPC 强类型客户端与领域模型定义
│   ├── sources/          # GitHub 与 SkillHub 上游导入及更新流程
│   └── usage/            # Hook + 会话日志融合调用统计看板
├── src-tauri/src/        # 纯 Rust Tauri 宿主、无窗口 CLI 与核心工作区引擎
│   ├── bundle/           # 免 Git 本地工作区初始化与 .zip 迁移包导出/预览/合并
│   ├── catalog/          # 资源清点、校验、标签与 7 方言 Subagent 转换（agent_formats）
│   ├── cli/              # 无窗口 clap CLI（JSON stdout/stderr）
│   ├── config/           # 工具路径预设、MAC 设备绑定与全局排序（order.toml）
│   ├── distribution/     # 两步式符号链接规划、安全接管与回滚
│   ├── mcp/              # MCP 工作台、0600 密钥隔离与 5 类配置无损合并
│   ├── ops/              # 65 项强类型操作（16 项只读）与 WorkspaceLock 跨进程锁
│   ├── plugins/          # 9 种格式 Plugin 工作台、多工具扫描与符号链接同步
│   ├── prompts/          # 按工具默认提示词工作台与敏感凭证泄露拦截
│   ├── sync/             # 限定 library/ + targets/ 的 Git 发布与 --ff-only 拉取
│   ├── upstream/         # SHA-1/SHA-256 GitHub 与 SkillHub 抓取、比对与备份
│   └── usage/            # 15 工具 Hook 适配器（hooks.rs）与离线会话日志补齐
├── skills/localskillhub/ # 官方 AI CLI Skill，便于个人资源库通过上游拉取纳管
├── docs/                 # 架构说明、CLI 手册、工具路径对照与批量创建示例
├── library/              # 内置 obra/superpowers 示例（由 .gitattributes 保留原始字节）
├── scripts/              # macOS 本机构建与原子覆盖安装脚本
└── tests/                # 前端领域逻辑与 SSR 冒烟测试（node --test）
```

## 架构

```mermaid
flowchart TB
    subgraph repo["本地或 Git 资源仓库（如 MyHub 或 .zip 迁移包）"]
        main["main：library/（skill、subagent、mcp、plugin、prompts）与 targets/"] -->|Actions| snapshot["catalog 分支：catalog.sqlite"]
    end
    subgraph device["本机（纯原生 Tauri 2 单二进制）"]
        ui["React 界面（src/，6 语言 + RTL）"] -->|Tauri IPC| rust["Rust 引擎（src-tauri/src/，65 项操作）"]
        cli["无窗口 CLI（localskillhub cli）"] --> rust
        rust --> local[".local/（锁、state.sqlite、usage.sqlite、mcp-secrets.toml、rendered-agents、备份）"]
        rust -->|HTTPS 白名单| upstream["公开 GitHub（SHA-1/SHA-256）/ SkillHub"]
        rust <-->|限定范围 Git 同步或 .zip 迁移| main
        rust -->|确认后建链与无损配置合并| links["15 工具符号链接、7 方言 Subagent、MCP、Plugin、默认提示词与 Hook"]
    end
```

各包职责、`WorkspaceLock` 跨进程锁与数据布局详情见 [docs/architecture.md](docs/architecture.md)。

## 测试与验证

执行与 CI（`ubuntu-latest`、`macos-latest`、`windows-latest`）一致的验证命令：

```sh
npm run check                                                                              # TypeScript 类型检查
npm test                                                                                   # 前端领域与 SSR 测试
npm run build                                                                              # 类型检查 + Vite 构建
cargo test --manifest-path src-tauri/Cargo.toml --release --locked --features tauri/custom-protocol
./localskillhub list --ids-only                                                            # 无窗口 CLI 冒烟检查
```

## 构建与发布

原生安装包输出到 `src-tauri/target/release/bundle/` 下的 `dmg/`、`nsis/`、`deb/` 或 `rpm/`。

推送符合 `vMAJOR.MINOR.PATCH` 格式的 Tag 会触发自动发布流水线（见 [`.github/workflows/release.yml`](.github/workflows/release.yml)）：

- Tag 版本必须与 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json` 中的版本号一致；
- 自动构建并校验 5 个平台制品（`aarch64.dmg`、`x86_64.dmg`、`windows_x64-setup.exe`、`linux_amd64.deb`、`linux_x86_64.rpm`）及汇总的 `SHA256SUMS`。

## 兼容性

| 项目 | 支持范围 | 说明 |
| --- | --- | --- |
| 应用版本 | `0.2.x`（`v0.2.2`） | 当前 Beta 维护分支 |
| 界面语言 | `zh`、`en`、`fr`、`ru`、`es`、`ar` | 支持 6 种语言实时切换及阿拉伯语 RTL 布局 |
| macOS | 12.0+（`arm64`、`x86_64`） | 当前使用 Ad-hoc 签名（`signingIdentity: "-"`） |
| Windows | Windows 10/11（`x64`） | 需 WebView2 及开发者模式或符号链接权限 |
| Linux | `x86_64`（`.deb`、`.rpm`） | 需 WebKitGTK 4.1 运行环境 |
| Git 上游对象格式 | SHA-1（40 位）与 SHA-256（64 位） | 公开 GitHub 仓库及 SkillHub 包 |
| Subagent 可分配工具 | 全部 15 个工具（`7` 种方言） | 支持 `.md` / `.agent.md` 与 `.toml` 双格式创作、只读沙箱映射与 UI 实时预览 |
| 生态工作台 | MCP（`5` 类结构）、Plugin（`9` 种格式）、默认提示词 | `.local/mcp-secrets.toml`（`0600`）密钥隔离、`plugin_scan` 发现、明文密钥拦截 |
| 调用统计与 Hook | 全部 15 个工具 | 可选 Hook 调用监控（`#/hooks`）+ 离线会话日志补齐 + 启动/聚焦自动刷新 |
| 无窗口操作集合 | `65` 项强类型操作（`16` 项只读） | 桌面端与 CLI 共享同一原生 Rust 引擎及 `.local/workspace.lock` |

## 安全

请勿在公开 Issue 中披露安全漏洞。安全问题请按照 [SECURITY.md](SECURITY.md) 中的指引通过 GitHub Security Advisories 私密提交。

核心安全边界包括：符号链接操作强制经预览确认、失败时不静默退化为复制、内置 Git 发布严格限定于 `library/` 与 `targets/` 并拦截私钥与敏感凭证、上游抓取限定 HTTPS 白名单主机以及严格的 WebView CSP。

## 常见问题

### `./localskillhub` 只显示 `obra/superpowers`，没有看到个人资源库

未传 `--root` 或 `LOCALSKILLHUB_ROOT` 时，源码仓库启动脚本 `./localskillhub` 默认读取本仓库自身的示例资源库。请显式传入 `--root /path/to/MyHub`，或直接调用已安装的桌面应用二进制（`.../localskillhub cli ...`）以自动读取桌面端选中的工作区。

### macOS 提示应用无法打开或来自未识别开发者

当前 `v0.2.x`（含 `v0.2.2`）macOS 预编译安装包使用 Ad-hoc 签名（`-`），尚未进行 Apple 公证。请先对照 Release 页面的 `SHA256SUMS` 校验 DMG 完整性，确认来源可信后再在「系统设置 → 隐私与安全性」放行，或执行 `xattr -dr com.apple.quarantine /Applications/LocalSkillHub.app`。

### Windows 创建符号链接失败

请在 Windows 设置中开启「开发者模式」（或使用具有创建符号链接权限的账户），并确认目标盘文件系统支持符号链接。失败时 LocalSkillHub 会报错并恢复原状，不会静默改为复制文件。

### OpenClaw 或 Hermes 未加载项目中的软链接 Skill

- **OpenClaw**：将可信资源库的 `library/` 路径加入配置项 `skills.load.allowSymlinkTargets`，并重新打开会话。
- **Hermes**：在可信项目目录执行 `hermes skills trust`，随后重启会话。

更多客户端发现条件请参考 [docs/tool-paths.md](docs/tool-paths.md)。

## 贡献指南

欢迎提交 Issue 和 Pull Request。开始贡献前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，并注意：

1. 提交信息遵循 Conventional Commits 规范；
2. 提前在本地跑通类型检查、前端测试、Rust 测试与 CLI 检查；
3. 涉及用户可见变更时同步更新 `README.md` 与 `README.zh-CN.md`；
4. 除非明确更新上游示例，否则请勿修改 `library/` 下的第三方原始文件。

## 维护者

- [@AllenDEricDAlexander](https://github.com/AllenDEricDAlexander) — 项目维护与架构设计

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
