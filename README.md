# LocalSkillHub

LocalSkillHub 是一款纯 Rust + React 原生 Tauri 2 桌面应用。它用独立的 Git 资源库（例如个人维护的 `MyHub`）统一管理 Skill 和 Codex Subagent，用原生目录选择窗口绑定项目，用链接计划控制分发。日常使用只需打开应用，无需启动服务器、浏览器或外部脚本运行时。

支持 15 个开发工具，包括 Codex、Claude Code、Gemini CLI、Grok、OpenCode、OpenClaw、Hermes、Pi、MiniMax Code、Kimi Code、DeepSeek Harness、agy、omp、Copilot CLI 和 WorkBuddy。查看[各工具的默认路径、环境变量及加载条件](docs/tool-paths.md)。

本仓库自带一套完整的 `obra/superpowers`（15 个 Skill）作为开箱示例，并在 [`skills/localskillhub/`](skills/localskillhub/SKILL.md) 提供官方 AI 操作 Skill，方便你的个人资源库通过 GitHub 上游拉取纳管。

## 让 AI 管理资源

桌面安装包本身即内置无窗口原生 Rust CLI，源码仓库根目录也可运行 `./localskillhub --help`。默认输出 UTF-8 JSON，支持从标准输入接收原文或混合组清单。参见[命令行示例、参数与错误处理](docs/cli.md)。

```sh
./localskillhub groups
./localskillhub list --local --ids-only
./localskillhub create skill code-review --group 研发 --file ./SKILL.md
./localskillhub create agent reviewer --group 研发 --file ./reviewer.toml
./localskillhub assign --group 研发 --tool codex --dry-run
```

## 打开应用

| 系统 | 安装和启动 |
| --- | --- |
| macOS | 打开 `LocalSkillHub_*.dmg`，将 `LocalSkillHub.app` 拖入 `Applications`（已有旧版时点击系统「替换」），推出磁盘映像后启动。 |
| Windows | 运行 `*-setup.exe` 安装到当前用户，随后从开始菜单打开。需要 WebView2。 |
| Linux | Debian / Ubuntu 安装 `.deb`，Fedora / RHEL 安装 `.rpm`，包管理器会自动处理 WebKitGTK 等依赖。 |

安装包单二进制内置界面与原生 Rust 引擎，个人资源位于你独立的 Git 资源库（包含 `library/` 目录；`targets/` 分配与设备清单在首次配置时按需自动创建）。首次使用请选择已克隆的资源库根目录，应用会记住这个位置，下次直接打开。在「本机设置」里可以随时切换资源库。使用 Git 同步时需要本机安装 Git 并配置好远端凭证。

- 在「资源库」按 `⌘F` 或 `Ctrl+F` 搜索。按 `⌘R` 或 `Ctrl+R` 刷新工作区。
- 导入时用系统窗口选择目录或 Subagent TOML。资源详情中的文件夹按钮可直接定位到库内目录。
- 打开、切换或退出应用均不会自动执行未确认的链接计划。已创建的链接在应用退出后仍可使用。

Windows 应启用开发者模式，或使用有创建符号链接权限的账户，文件系统也需要支持符号链接。创建失败时程序会报告错误并恢复该项原状，不会静默改成复制文件。

## 第一次使用

1. 在「本机设置」确认已使用的开发工具，核对全局配置根目录、项目 Skill 相对目录和共享路径提示。
2. 打开「资源库」，从模板新建，或选择本机文件夹并点击「扫描资源」。可导入一个含 `SKILL.md` 的目录、单个 Subagent TOML，也可选择上一级目录批量导入。原件保持不变。
3. 在「全局分配」选择工具，勾选分组（支持开启整组自动纳入订阅）或展开后逐项选择。需要项目级分配时，先到「项目管理」创建项目并绑定根目录。
4. 预览并同步链接状态，按作用域、工具和资源核对目标位置、源路径和操作类型，确认后执行。
5. 在「操作记录」检查结果。可回滚的记录允许还原链接或取回接管前的原件。

**接管已有安装**　先导入并分配资源，在链接同步预览中逐项确认。原件将整体移入资源库的 `.local/backups/`，再建立直达库内 Skill 的链接。跨磁盘、内容与执行权限不符、有未识别的额外文件时均保留原状。

## 整理与更新资源

在「资源库」点击「新建本地」可直接编写 Skill 和 Subagent。也可点击「从上游导入」跟踪公开 GitHub 仓库（同时兼容 SHA-1 40 位与 SHA-256 64 位 Git 仓库）及 [SkillHub](https://skillhub.cn/install/skillhub.md) 包名（`slug` 或 `@namespace/slug`）。

- **来源**可切换「全部来源」「本地维护」和「跟踪上游」。本地维护的成员不参与上游检查和拉取。
- **检查与拉取更新**按实际文件内容哈希比对，更新前在 `.local/upstream-backups/` 自动备份旧文件及元数据。
- **切换维护方式**支持原地将上游资源转为本地维护，或切换到自己的 GitHub Fork，已安装的软链接路径保持不变。

## 从源码构建与验证

开发机安装 Git、Node.js 22.12+（带 npm）及当前稳定版 Rust。按 [Tauri 2 环境要求](https://v2.tauri.app/start/prerequisites/) 准备 macOS 命令行开发工具、Windows C++ Build Tools 或 Linux 系统依赖。

```sh
npm ci                             # 安装前端与 Tauri CLI 依赖
npm run tauri dev                  # 启动开发窗口
npm run tauri build                # 构建当前平台的原生安装包（macOS 含 .dmg）
./scripts/build-install-macos.sh   # macOS 本机一键构建并原子覆盖安装到 /Applications
```

发布包位于 `src-tauri/target/release/bundle/` 下的 `dmg/`、`nsis/`、`deb/` 或 `rpm/`。

### 测试与检查

```sh
npm run check
npm test
cargo test --manifest-path src-tauri/Cargo.toml --release --locked --features tauri/custom-protocol
./localskillhub list --ids-only
```

详细数据模型、配置示例和故障处理见 [架构文档](docs/architecture.md)。
