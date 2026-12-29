# LocalSkillHub

用一个 Git 仓库管理个人的 Skill 和 Codex Subagent。在浏览器里选择资源、工具和作用域，确认计划后在本机创建符号链接。所有已分发的 Skill 都指向当前克隆里的源目录。

## 启动

本机需要 Git、uv、Python 3.11 或更高版本，以及带 npm 的 Node.js 22.12 或更高版本。在仓库根目录运行下列命令。

```sh
# macOS / Linux
python3 run.py
```

```powershell
# Windows
py -3 run.py
```

首次启动会按锁文件安装依赖，后端默认使用 uv 管理的 Python 3.13。访问 [管理页面](http://127.0.0.1:5187/) 或 [FastAPI 接口文档](http://127.0.0.1:8731/docs)。按 Ctrl+C 可一起停止两个服务。停止服务后，已经创建的软链接仍可使用。

Windows 应启用开发者模式，或使用有创建符号链接权限的账户。文件系统也需要支持符号链接。创建失败时程序会报告错误并尝试恢复该项原状，不会改成复制文件。参见 [Python 的 Windows 符号链接说明](https://docs.python.org/3/library/os.html#os.symlink)。

## 第一次使用

1. 在「本机设置」确认 Codex 和 Claude Code 的配置根目录。默认读取 `CODEX_HOME` 和 `CLAUDE_CONFIG_DIR`，未设置时分别使用 `~/.codex` 和 `~/.claude`。
2. 打开「资源库」，从模板新建，或填写本机目录并点击「扫描资源」。可导入一个含 `SKILL.md` 的目录、单个 Subagent TOML，也可选择上一级目录批量导入。原件保持不变。
3. 在「全局分配」勾选目标工具，或先到「项目管理」创建项目并绑定已存在的根目录。资源库也可批量选择资源，直接在同一个窗口里给多个项目分配。
4. 选择「保存并预览」，检查「链接计划」中的目标位置、源路径和操作类型，勾选希望执行的项目，再确认应用。
5. 在「操作记录」检查结果。可回滚的记录允许还原链接或取回接管前的原件。回滚仅影响本机，分配清单保持原样。

**接管已有安装**　如果导入的原件本身就在目标位置，必须先完成导入和分配。只有文件或目录逐项一致时才能选择「接管原件」。程序将原件移入本仓库的 `.local/backups/`，再创建链接。跨磁盘接管、额外文件、修改过的内容、未纳管的软链接都会阻止接管。导入会忽略缓存，原件中的额外缓存也可能导致严格比对不通过。

## 整理与更新 Skill

在「资源库」按用途分类、场景标签、导入来源和分配作用域组合筛选。搜索框也能查中文用途、上游仓库和原始路径。导入来源指最初从哪里收集资源，当前分配状态另行显示。「编辑标签」只修改库内 `meta.toml`，保留 Skill 正文和脚本。

「上游更新」用于跟进作者发布的版本。「Git 同步」用于在自己的设备之间共享资源和配置。两者都由你发起。

1. 打开「上游更新」，点击「从上游导入」，填写公开 GitHub 仓库地址或 [SkillHub](https://skillhub.cn/install/skillhub.md) 包名（`slug` 或 `@namespace/slug`）。分支或版本留空时跟踪默认分支或最新发布版。导入前可按 Skill 勾选。
2. 已从本机导入的 Skill 可在「未关联」中补充上游及相对目录。确认关联会移动仓库内的副本，保留原内容，首次比对有差异时按本地定制保护。同一仓库的不同版本或定制版使用不同组别。
3. 「检查更新」只查询版本。未记录原始版本时，用「预览更新」核对已关联目录的内容。展开组别可查看每个 Skill 的原始路径，点击「查找上游新增资源」可发现同一仓库中新发布的 Skill。
4. 在预览中确认新增、修改、移除的文件数，再勾选所需项并确认写入。本地定制需要单独选择、额外确认。冲突和上游已移除的 Skill 均保留本地内容。更新保留本地用途、标签和分配，旧版备份在 `.local/upstream-backups/`。

检查和预览不修改资源库，也不建立链接。已链接的资源在确认写入后立即生效。预览有效期为一小时。GitHub 下载指定提交的仓库归档，压缩包上限为 256 MiB，解压内容上限为 512 MiB，单文件上限为 100 MiB。下载的脚本不会由更新器执行。

## 链接位置

| 资源 | 全局默认位置 | 项目根目录下 |
| --- | --- | --- |
| Codex Skill | `~/.codex/skills/<name>` | `.agents/skills/<name>` |
| Claude Code Skill | `~/.claude/skills/<name>` | `.claude/skills/<name>` |
| Codex Subagent | `~/.codex/agents/<name>.toml` | `.codex/agents/<name>.toml` |

Skill 使用目录链接，Subagent 使用文件链接。Claude Code 的自定义 Agent 使用 Markdown，本版仅对其开放 Skill 分配。参见 [Claude Code Skills](https://code.claude.com/docs/en/skills) 与 [Claude Code Subagents](https://code.claude.com/docs/en/sub-agents)。

链接使用当前设备上的绝对路径，避免把链接提交到业务项目。程序不会改写项目的 Git 忽略规则。通过任一链接直接编辑资源会同步改变仓库原件和所有引用该原件的本机位置。

## GitHub 与换机

- 建议使用私有仓库。首次发布程序代码需单独通过 Git 完成，例如在核对 `origin` 和提交内容后运行 `git push -u origin main`。管理页会拒绝夹带未发布的程序代码。
- 「Git 同步」会显示待上传的 `library/`、`targets/` 文件。点击「检查远端」刷新分支状态，确认后可提交并推送共享资源。拉取只允许快进，若本地有未提交变更或分支分叉，请先在 Git 中处理。
- 另一台设备克隆仓库后启动，给已存在的项目 ID 绑定本机目录，再应用链接计划。未绑定的项目不会自动创建。**无需迁移旧设备的 `.local/`。**
- 当源文件路径不变时，Git 拉取的内容会立即通过已创建的软链接生效。新增、取消分配或更换路径后，需要重新预览并应用链接计划。
- GitHub Actions 会根据 `main` 生成只含共享数据的 `catalog.sqlite`，发布到独立的 `catalog` 分支。需要仓库允许 Actions 写入该分支。工作流未启用时，本机仍可从资源文件和 TOML 正常工作。
- 删除未分配且未链接的资源会把本机文件移到 `.local/trash/`。发布前请检查凭证、隐私内容和第三方许可，程序只拦截常见风险文件及部分凭证格式。

## 开发与验证

前端和后端可分别启动。以下两组命令分别从仓库根目录开始。

```sh
cd backend
uv run --frozen pytest -q
uv run --frozen ruff check hub tests
uv run --frozen python -m uvicorn hub.api:app --host 127.0.0.1 --port 8731
```

```sh
cd frontend
npm ci
npm run build
npm run dev
```

后端目录下也可以使用 CLI。将示例参数替换成预览返回的版本号和操作键。可重复指定 `--key`。

```sh
uv run --frozen python -m hub plan
uv run --frozen python -m hub apply --revision REVISION --key KEY
uv run --frozen python -m hub snapshot --output ../.local/catalog.sqlite --commit working-tree
```

详细数据模型、配置示例和故障处理见 [架构文档](docs/architecture.md)。
