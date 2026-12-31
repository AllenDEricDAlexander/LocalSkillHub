# 开发工具的 Skill 发现路径

LocalSkillHub 的分配清单支持下列 15 个工具。在「本机设置」中，每个工具可设置全局配置目录和相对于项目根目录的 Skill 目录。全局配置目录由程序追加 `skills/<name>/SKILL.md`，项目 Skill 目录由程序追加 `<name>/SKILL.md`。Codex 子代理使用全局配置目录下的 `agents/<name>.toml`，项目子代理放在 `.codex/agents/`。

下表记录 2026-12-29 核对的默认分发位置及官方文档或源码。`~` 表示本机用户主目录，项目路径以所绑定的项目根目录为起点。

| 工具 | 全局 Skill 目录 | 项目 Skill 目录 | 路径依据与其他发现位置 |
|---|---|---|---|
| Codex | `~/.codex/skills` | `.agents/skills` | 沿用现有配置和 Codex 子代理的根目录。新版 Codex 公共文档使用 `~/.agents/skills`。[安装文档](https://developers.openai.com/api/reference/cli) · [旧全局目录的维护记录](https://github.com/openai/codex/issues/14941) |
| Claude Code | `~/.claude/skills` | `.claude/skills` | 用户级和项目级原生目录。[Skills](https://code.claude.com/docs/en/skills) |
| Gemini CLI | `~/.gemini/skills` | `.agents/skills` | 项目原生目录 `.gemini/skills`，共享目录优先；全局亦兼容 `~/.agents/skills`。[管理 Agent Skills](https://geminicli.com/docs/cli/using-agent-skills/) |
| Grok | `~/.grok/skills` | `.grok/skills` | Grok Terminal UI 原生目录。[Skills](https://docs.grok.com/build/features/skills-plugins-marketplaces) |
| OpenCode | `~/.config/opencode/skills` | `.agents/skills` | 项目原生目录 `.opencode/skills`，同时支持 `.claude/skills` 和 `.agents/skills`。[Skills](https://opencode.ai/docs/skills/) |
| OpenClaw | `~/.openclaw/skills` | `.agents/skills` | 项目路径相对于 OpenClaw 当前 workspace，另支持其原生 `<workspace>/skills`。项目软链接加载条件见下文。[Skills](https://docs.openclaw.ai/tools/skills) |
| Hermes | `~/.hermes/skills` | `.agents/skills` | 另支持 `.hermes/skills`，项目发现以受信任 Git 工作区为前提。[Skills System](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/user-guide/features/skills.md) |
| Pi | `~/.pi/agent/skills` | `.agents/skills` | 项目原生目录 `.pi/skills`，同时支持共享的用户及项目 Skill 目录。[Skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md) |
| MiniMax Code | `~/.minimax/skills` | `.agents/skills` | 用户数据目录可按 profile 变化，项目原生目录 `.minimax/skills`，兼容 `.agents/skills`。[CLI](https://github.com/MiniMax-AI/minimax-code/blob/main/README.md) · [Skill 创建器](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/local-runtime/assets/skills/skill-creator/SKILL.md) · [团队 Skill 仓库](https://github.com/MiniMax-AI/mcode-stack) |
| Kimi Code | `~/.kimi/skills` | `.agents/skills` | 项目原生 `.kimi/skills`，还发现 `.claude/skills` 和 `.codex/skills`。用户共享目录 `~/.config/agents/skills` 优先于 `~/.agents/skills`。[Agent Skills](https://moonshotai.github.io/kimi-cli/en/customization/skills.html) |
| DeepSeek Harness | `~/.dsh/skills` | `.agents/skills` | 项目原生目录 `.dsh/skills` 优先。文件系统 Skill provider 支持本地及共享目录。[Skills 文件系统 provider](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/skill/skill-filesystem/README.md) · [实现说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/skills.md) |
| Antigravity | `~/.gemini/config/skills` | `.agents/skills` | Antigravity App 和 CLI 共用该个人目录。CLI 还扫描 `~/.gemini/antigravity-cli/skills` 与 `~/.gemini/skills`。[Customization discovery](https://antigravity.google/docs/customization-discovery/?tab=cli) |
| omp | `~/.omp/agent/skills` | `.omp/skills` | oh-my-pi 原生 provider。命名 profile 的用户目录可能不同。[配置发现](https://github.com/can1357/oh-my-pi/blob/main/docs/config-usage.md) · [Skills](https://github.com/can1357/oh-my-pi/blob/main/docs/skills.md) |
| Copilot CLI | `~/.copilot/skills` | `.agents/skills` | 项目另支持 `.github/skills` 与 `.claude/skills`，个人亦支持 `~/.agents/skills`。[Adding agent skills](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills) |
| WorkBuddy | `~/.workbuddy/skills` | `.codebuddy/skills` | 个人技能见官方迁移说明；项目进行代码开发时读取兼容 Code CLI 的项目目录。[常见问题](https://wb.tencentbuddy.com/docs/workbuddy/From-Beginner-to-Expert-Guide/FAQ) · [项目级代码开发配置](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Project) |

程序会读取运行环境中的 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`GEMINI_CLI_HOME`、`GROK_HOME`、`XDG_CONFIG_HOME`（OpenCode）、`OPENCLAW_STATE_DIR`、`HERMES_HOME`、`PI_CODING_AGENT_DIR`（Pi 与 omp 默认 profile）、`MINIMAX_DATA_DIR` 或 `MAVIS_DATA_DIR`、`MINIMAX_PROFILE`、`DSH_HOME`、`PI_CONFIG_DIR` 与 `OMP_PROFILE`（omp，可兼容 `PI_PROFILE`）、`COPILOT_HOME` 等覆盖项。Gemini CLI 的变量值是 `.gemini` 的父目录。客户端启动参数、独立 profile、自定义的技能目录和桌面程序启动环境可能影响实际路径，此时在「本机设置」中填写客户端当前使用的根目录。留空可恢复默认路径及环境覆盖值。配置仅存在当前设备的 `.local/device.toml`。

对于仅分配 Codex Skill、采用新版全局目录的设备，可将 Codex 全局配置目录设为 `~/.agents`。同时分配 Codex TOML 子代理时，沿用 `~/.codex` 根目录，保证 `agents/` 仍指向 Codex 的配置位置。

## 共用项目目录与显式项目建链

- **共用目录与独立目录划分（11 + 4）**：默认情况下，11 个工具（Codex、Gemini CLI、OpenCode、OpenClaw、Hermes、Pi、MiniMax Code、Kimi Code、DeepSeek Harness、Antigravity、Copilot CLI）共用项目相对目录 `.agents/skills`；相同 Skill 分配给多个共用工具时只创建**同一条**物理软链接（`<项目根目录>/.agents/skills/<name>`）。其余 4 个工具默认使用各自独立的项目 Skill 目录：Claude Code（`.claude/skills`）、Grok（`.grok/skills`）、omp（`.omp/skills`）、WorkBuddy（`.codebuddy/skills`）。工具自己的可见性设置和同名优先级由各客户端决定；需要单独的项目 Skill 目录时，也可在「本机设置」依照上表中的原生路径调整对应工具的项目目录。
- **显式项目实体化建链（Explicit Project Materialization）**：只要将某个 Skill（或 Subagent）显式分配给某个已绑定本机目录的项目并执行同步（CLI `apply` 或界面「保存并同步」），LocalSkillHub **始终**会在该项目目录内创建对应的物理软链接（11 个共用工具写入 `<项目根目录>/.agents/skills/<name>`，独立工具分别写入 `.claude/skills/<name>`、`.grok/skills/<name>`、`.omp/skills/<name>`、`.codebuddy/skills/<name>`，Subagent 按各工具原生项目目录写入），**即使同一资源已同时在全局启用也不例外**——确保项目目录自包含、开箱即用。仅修改分配清单（如 CLI `assign`）只会写入 `targets/projects/<id>.toml`，必须执行 `apply`（或界面「保存并同步」）后软链接才会在磁盘生成。
- **隐藏目录命名与本机目录绑定前提**：共享目录名采用复数 `skills` 且以点号 `.` 开头（即 **`.agents/skills`**，在 macOS / Linux 下为隐藏目录；macOS Finder 中按 `Cmd + Shift + .` 可切换显示隐藏目录，或通过 `ls -la <项目根目录>/.agents/skills` 查看）。物理软链接落盘的前提是项目已在当前设备绑定本机目录；未绑定目录（`unbound` /「待绑定」）的项目仅将分配清单保存在 `targets/projects/<id>.toml` 中，待绑定本机项目文件夹并同步后自动创建软链接。

## 从另一台设备恢复

1. 拉取 LocalSkillHub 仓库并在「本机设置」确认当前设备的各工具目录。
2. 逐个绑定项目的本机根目录，在全局或项目分配页核对所需 Skill。
3. 在链接计划中检查路径和资源 ID，选择要应用的计划。链接创建后，从对应客户端的技能列表确认发现结果。不同系统、版本、权限或沙箱条件可能影响链接加载。
4. 如果目标已有不同内容或其他未受管链接，核对冲突项。操作记录提供可用的回滚入口。

### 客户端加载条件

**OpenClaw** 的工作区目录具有软链接边界。项目链接指向仓库 `library/` 中的资源时，可能需要将该可信资源根的绝对路径添加到 OpenClaw 配置 `skills.load.allowSymlinkTargets` 数组，并重新打开会话。只添加确实用于分发的资源根。存在多种资源根时分别添加。[Skills config](https://docs.openclaw.ai/tools/skills-config#symlinked-skill-roots) · [软链接排查](https://docs.openclaw.ai/gateway/troubleshooting/skills-and-model-providers)

**Hermes** 对项目发现有显式信任环节，在可信项目内执行 `hermes skills trust` 后重新开始会话。旧客户端可能缺少项目发现或跟随目录软链接能力，按客户端版本确认。[项目技能与信任](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/user-guide/features/skills.md#project-local-skills) · [目录扫描实现](https://github.com/NousResearch/hermes-agent/blob/main/agent/skill_utils.py)

**omp** 的默认 profile 路径为 `~/.omp/agent`。如启用命名 profile 或迁移到 XDG 目录，可用 `omp config path` 检查当前路径后在本机设置中登记。[配置文档](https://github.com/can1357/oh-my-pi/blob/main/docs/config-usage.md) · [环境变量](https://github.com/can1357/oh-my-pi/blob/main/docs/environment-variables.md)

**WorkBuddy** 的上述位置来自桌面产品官方文档。具体版本对外部目录软链接的加载行为还需在桌面应用技能列表确认。

### 验证范围

路径默认值来自上表的官方文档或源码。分配和回滚由 LocalSkillHub 负责，客户端本身应以各自的实际技能发现结果为准。调用统计目前只解析已有 Codex 与 Claude Code 会话日志。
