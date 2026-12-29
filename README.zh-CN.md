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

基于纯 Rust + Tauri 2 的原生桌面应用与无窗口 CLI，用独立 Git 仓库与显式确认的符号链接统一管理 AI Skill 和 Codex Subagent。

LocalSkillHub 将 Skill（`SKILL.md` 目录）和 Codex Subagent（`*.toml` 定义）存放在独立的 Git 资源库（例如个人维护的 `MyHub`）中，通过原生目录选择窗口绑定项目根目录，并以经预览确认的符号链接分发到 **15 个 AI 开发工具**。日常使用无需启动后台守护进程、浏览器、Python 运行时或本地 HTTP 服务。

本源码仓库在 `library/` 下自带一套 `obra/superpowers`（15 个 Skill）作为开箱示例，并在 [`skills/localskillhub/`](skills/localskillhub/SKILL.md) 提供官方 AI CLI 操作 Skill，方便你的个人资源库通过上游拉取纳管。注意：桌面端界面当前为简体中文，内置调用统计目前仅解析 Codex 与 Claude Code 本机会话日志。

## 功能特性

- **单一资源库归属**：Skill 与 Codex Subagent 集中存放在独立 Git 仓库（`library/` 与按需生成的 `targets/`），与应用二进制解耦。
- **两步式显式符号链接分发**：支持全局及项目级分配（含整组动态订阅），先预览包含 `create` / `relink` / `remove` / `adopt` / `conflict` 状态的链接计划，仅执行经确认的条目。
- **安全接管与回滚**：接管已有同内容安装前自动备份到 `.local/backups/`；建链失败时恢复原状，绝不静默退化为复制文件；可回滚记录写入 `.local/state.sqlite`。
- **支持 15 个工具与共享目录去重**：按设备配置各工具全局根目录与项目 Skill 目录；共用 `.agents/skills` 的多个工具共享同一条物理软链接。
- **上游跟踪与本地创作**：支持新建本地资源或原子批量创建 Skill + Subagent 混合组；支持跟踪公开 GitHub 仓库（同时兼容 SHA-1 40 位与 SHA-256 64 位对象格式）及 [SkillHub](https://skillhub.cn/install/skillhub.md) 包，按实际内容哈希比对并备份至 `.local/upstream-backups/`。
- **内置无窗口 CLI**：与桌面端共享同一个原生 Rust 引擎和 `.local/workspace.lock`，无需打开 GUI 窗口，默认输出 UTF-8 JSON，完整覆盖全部 35 项桌面操作。
- **受限范围的 Git 同步与多设备路径**：仅发布 `library/` 与 `targets/`（内置私钥与敏感凭证拦截），拉取强制快进（`--ff-only`），并按硬件 MAC 地址在 `targets/devices.toml` 中记忆各设备项目路径。

## 项目状态

> [!IMPORTANT]
> LocalSkillHub 当前版本为 `v0.1.0`（早期 Beta 阶段）。核心流程已在 CI 中通过 macOS、Windows 与 Linux 三平台验证，但 `v1.0.0` 前 CLI Schema 与本地存储格式仍可能随次版本演进。所有符号链接变更均需用户预览确认后才会执行。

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

- Git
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

### 3. 在桌面应用中打开你的资源库

1. 启动 **LocalSkillHub**。
2. 选择包含 `library/` 目录的本地 Git 资源库根目录（例如你的 `MyHub` 仓库，或本仓库以体验示例数据）。应用会记住该位置，下次直接打开。
3. 在「本机设置」核对各工具路径后，继续阅读[使用方法](#使用方法)。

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

个人资源库仅需包含 `library/` 目录即可打开。`targets/` 会在首次保存分配、项目或设备路径时自动按需创建，`.local/` 为 Git 忽略的本机状态：

```text
MyHub/
├── library/                    # 受管 Skill、Subagent、元数据与可选全局 tags.toml
├── targets/                    # 按需生成：global.toml、devices.toml、projects/*.toml
└── .local/                     # Git 忽略：workspace.lock、state.sqlite、usage.sqlite、backups/
```

## 使用方法

### 桌面端首次使用流程

1. **本机设置**：确认已使用的开发工具，核对全局配置根目录、项目 Skill 相对目录及共享目录提示。
2. **资源库**：从模板新建资源，或选择含 `SKILL.md` 的目录、单个 Subagent `.toml` 或上一级目录进行扫描批量导入，原件保持不变。
   - 快捷键：`⌘F` / `Ctrl+F` 搜索，`⌘R` / `Ctrl+R` 刷新工作区。
3. **全局分配与项目管理**：选择工具并勾选分组（支持开启整组自动纳入订阅）或逐项选择。需要项目级分配时，先创建项目并绑定本机根目录。
4. **预览并同步链接**：逐项核对目标路径、源路径及操作类型（`create`、`relink`、`remove`、`adopt`、`conflict`），确认后执行。
5. **操作记录**：查看执行结果，可回滚记录支持还原链接或从 `.local/backups/` 取回接管前的原件。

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
./localskillhub create agent reviewer --group "研发" --file ./reviewer.toml
./localskillhub assign --group "研发" --tool codex --dry-run
./localskillhub plan --pretty
./localskillhub apply --revision "<revision>" --key "<key>"

# 查看并调用全部 35 项强类型桌面操作（其中 8 项为只读）
./localskillhub schema
./localskillhub call git_status
```

退出码说明：`0` 执行完成（仍需检查 `issues` / `skipped` / `errors`）；`1` 部分失败（`stdout` 保留已完成结果）；`2` 参数或校验错误。完整参数示例参见 [docs/cli.md](docs/cli.md) 与官方 Skill [`skills/localskillhub/SKILL.md`](skills/localskillhub/SKILL.md)。

## 支持的工具

LocalSkillHub 支持向以下 **15 个 AI 开发工具**分发资源：

Codex（Skill 与 TOML Subagent）、Claude Code、Gemini CLI、Grok、OpenCode、OpenClaw、Hermes、Pi、MiniMax Code、Kimi Code、DeepSeek Harness、agy（Antigravity）、omp（oh-my-pi）、Copilot CLI 和 WorkBuddy。

各工具默认全局目录、项目目录、环境变量覆盖项及客户端软链接加载条件见 [docs/tool-paths.md](docs/tool-paths.md)。

## 项目结构

```text
.
├── src/                  # React + TypeScript 前端，按领域分包（app、platform、library、sources、assignments、management、usage）
├── src-tauri/src/        # 纯 Rust Tauri 宿主、无窗口 CLI 与核心工作区引擎
├── skills/localskillhub/ # 官方 AI CLI Skill，便于个人资源库通过上游拉取纳管
├── docs/                 # 架构说明、CLI 手册、工具路径对照与批量创建示例
├── library/              # 内置 obra/superpowers 示例（由 .gitattributes 保留原始字节）
├── scripts/              # macOS 本机构建与原子覆盖安装脚本
└── tests/                # 前端领域逻辑与 SSR 冒烟测试（node --test）
```

## 架构

```mermaid
flowchart TB
    subgraph repo["Git 资源仓库（例如 MyHub）"]
        main["main：library/ 与按需生成的 targets/"] -->|Actions| snapshot["catalog 分支：catalog.sqlite"]
    end
    subgraph device["本机（纯原生 Tauri 2 单二进制）"]
        ui["React 界面（src/）"] -->|Tauri IPC| rust["Rust 引擎（src-tauri/src/）"]
        cli["无窗口 CLI（localskillhub cli）"] --> rust
        rust --> local[".local/（锁、state.sqlite、usage.sqlite、备份）"]
        rust -->|HTTPS 白名单| upstream["公开 GitHub（SHA-1/SHA-256）/ SkillHub"]
        rust <-->|限定范围发布 / 快进拉取| main
        rust -->|确认后执行链接计划| links["全局与项目工具符号链接"]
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
| 应用版本 | `0.1.x` | 当前 Beta 维护分支 |
| macOS | 12.0+（`arm64`、`x86_64`） | 当前使用 Ad-hoc 签名（`signingIdentity: "-"`） |
| Windows | Windows 10/11（`x64`） | 需 WebView2 及开发者模式或符号链接权限 |
| Linux | `x86_64`（`.deb`、`.rpm`） | 需 WebKitGTK 4.1 运行环境 |
| Git 上游对象格式 | SHA-1（40 位）与 SHA-256（64 位） | 公开 GitHub 仓库及 SkillHub 包 |
| Subagent 可分配工具 | 仅 Codex | `subagent/<slug>`（`*.toml`）定义 |
| 调用统计范围 | Codex 与 Claude Code | 增量扫描本机 JSONL 会话日志 |

## 安全

请勿在公开 Issue 中披露安全漏洞。安全问题请按照 [SECURITY.md](SECURITY.md) 中的指引通过 GitHub Security Advisories 私密提交。

核心安全边界包括：符号链接操作强制经预览确认、失败时不静默退化为复制、内置 Git 发布严格限定于 `library/` 与 `targets/` 并拦截私钥与敏感凭证、上游抓取限定 HTTPS 白名单主机以及严格的 WebView CSP。

## 常见问题

### `./localskillhub` 只显示 `obra/superpowers`，没有看到个人资源库

未传 `--root` 或 `LOCALSKILLHUB_ROOT` 时，源码仓库启动脚本 `./localskillhub` 默认读取本仓库自身的示例资源库。请显式传入 `--root /path/to/MyHub`，或直接调用已安装的桌面应用二进制（`.../localskillhub cli ...`）以自动读取桌面端选中的工作区。

### macOS 提示应用无法打开或来自未识别开发者

当前 `v0.1.0` macOS 预编译安装包使用 Ad-hoc 签名（`-`），尚未进行 Apple 公证。请先对照 Release 页面的 `SHA256SUMS` 校验 DMG 完整性，确认来源可信后再在「系统设置 → 隐私与安全性」放行，或执行 `xattr -dr com.apple.quarantine /Applications/LocalSkillHub.app`。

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
