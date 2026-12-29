# LocalSkillHub

LocalSkillHub 是一款 Tauri 2 桌面应用。它用 Git 仓库统一管理 Skill 和 Codex Subagent，用原生目录选择窗口绑定项目，用链接计划控制分发。日常使用只需打开应用，无需启动服务器或浏览器。

支持 15 个开发工具，包括 Codex、Claude Code、Gemini CLI、Grok、OpenCode、OpenClaw、Hermes、Pi、MiniMax Code、Kimi Code、DeepSeek Harness、agy、omp、Copilot CLI 和 WorkBuddy。查看[各工具的默认路径、环境变量及加载条件](docs/tool-paths.md)。

## 让 AI 管理资源

从仓库根目录运行 `./localskillhub --help`。已有的桌面包也能在无窗口模式运行 CLI。两者默认输出 JSON，支持从标准输入接收原文或混合组清单。参见[命令行示例、参数与错误处理](docs/cli.md)。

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
| macOS | 解压后把 `LocalSkillHub.app` 放入「应用程序」，双击启动。当前构建使用本地临时签名。 |
| Windows | 运行 `*-setup.exe` 安装到当前用户，随后从开始菜单打开。需要 WebView2。 |
| Linux | Debian 或 Ubuntu 安装对应架构的 `.deb` 后从应用菜单打开，包管理器会处理 WebKitGTK 等依赖。 |

安装包包含界面和本地引擎，个人资源仍然位于仓库。首次使用请选择已克隆的仓库根目录，其中包含 `library/` 和 `targets/global.toml`。应用记住这个位置，下次直接打开。在「本机设置」里可以切换资源库。使用 Git 同步时需要本机安装 Git 并配置好远端凭证。

- 在「资源库」按 `⌘F` 或 `Ctrl+F` 搜索。按 `⌘R` 或 `Ctrl+R` 刷新工作区。
- 导入时用系统窗口选择目录或 Subagent TOML。资源详情中的文件夹按钮可直接定位到库内目录。
- 打开、切换或退出应用均不会执行链接计划。已创建的链接在应用退出后仍可使用。

Windows 应启用开发者模式，或使用有创建符号链接权限的账户。文件系统也需要支持符号链接。创建失败时程序会报告错误并尝试恢复该项原状，不会改成复制文件。参见 [Python 的 Windows 符号链接说明](https://docs.python.org/3/library/os.html#os.symlink)。

## 第一次使用

1. 在「本机设置」选择已使用的开发工具，核对全局配置根目录、项目 Skill 相对目录和共享路径提示。修改仅保存在本机。
2. 打开「资源库」，从模板新建，或选择本机文件夹并点击「扫描资源」。可导入一个含 `SKILL.md` 的目录、单个 Subagent TOML，也可选择上一级目录批量导入。新建和导入时可以指定本地分组。原件保持不变。
3. 在「全局分配」选择工具，勾选组名旁的「整组」或展开后逐项选择。需要项目级分配时，先到「项目管理」创建项目并绑定根目录。切换工具时保留其他工具的草稿，可以统一保存。资源库的组标题旁也有「分配本组」入口。
4. 选择「保存并预览」，在「链接计划」按作用域、工具和资源分组核对目标位置、源路径和操作类型。工具筛选始终列出全部 15 个工具和对应计划数量，包括暂无计划的工具。勾选希望执行的项目，再确认应用。
5. 在「操作记录」检查结果。可回滚的记录允许还原链接或取回接管前的原件。回滚仅影响本机，分配清单保持原样。

**接管已有安装**　先导入并分配资源，在「链接计划」逐项确认。原件将整体移入本仓库的 `.local/backups/`，再建立直达库内 Skill 的链接。跨磁盘、内容与执行权限不符、有未识别的额外文件时均保留原状。项目 Skill 允许原件多出与现有 Python 源码对应的 `__pycache__` 字节码，备份仍包含这些文件。

如果项目中原先有链接指向另一个项目的同一 Skill，先接管被指向的原件。刷新计划后，只有指向另一项目中同一工具、同一资源 ID 的受管链接才能改成直连。旧链接会完整备份，支持在「操作记录」中恢复。其他外部链接继续保留。

## 整理与更新资源

在「资源库」点击「新建」可直接在本仓库编写 Skill 和 Subagent，无需外部仓库。创建一组时填写「本地分组」，用「添加成员」逐个设置类型、ID 和正文，同组可混合两种类型。每个成员的编辑内容独立保留，确认创建时统一写入。已有自定义组可直接添加成员。

资源库按上游仓库或本地分组展示，可以折叠分组，也可按用途分类、标签、来源、上游和作用域组合筛选。没有指定本地分组的资源按用途分类归组。搜索框还支持中文用途、上游仓库名和相对路径。「编辑标签」只更新库内 `meta.toml`。

- **来源**可在顶部切换「全部来源」「本地维护」和「跟踪上游」。本地维护的成员不参与上游检查和拉取。
- **上游**按平台和完整仓库名或包名精确匹配。上游版本和相对路径显示在资源详情里。
- **作用域**显示当前分配到的全局工具或项目。只导入过、尚未分配的资源会显示原来的作用域和未分配状态。具体链接状态以「链接计划」为准。
- **标签**用于补充分类。保留能帮助筛选的技术或场景，把详细用法放在摘要里。

同类型的资源使用唯一的安装名，忽略大小写。安装名默认取原文的 `name`。历史导入时加过前缀的资源会保留原来的安装路径，上游原文保持不变。新建、导入和关联时遇到同名资源会提示使用已有项，一个资源可以分配给多个项目和支持的工具。在资源库勾选所需资源后可切换上游继续挑选。「全选当前结果」只操作当前列表，「查看已选」可以复核所有勾选项，再进行批量分配。

在全局和项目分配中，点击「收起全部分组」可以只看组名和已选数量。组复选框显示横线时，代表仅分配了部分成员。整组勾选或取消只影响当前工具下符合筛选条件的组成员，折叠不改变勾选。保存时记录这些具体资源，后续加入分组的新成员需另行勾选。分配和保存均不会直接创建链接。

在「资源库」直接检查和拉取上游版本。「Git 同步」用于在自己的设备之间共享资源和配置。两者都由你发起。

1. 在「资源库」切换 Skill 或 Subagent。Skill 支持公开 GitHub 仓库和 [SkillHub](https://skillhub.cn/install/skillhub.md) 包名（`slug` 或 `@namespace/slug`），Subagent 支持 GitHub 中的 TOML 文件。分支或版本留空时跟踪默认分支或最新发布版。
2. 点击「从上游导入」可发现上游资源并按需勾选。已有本地资源可在详情的「关联来源」中补充仓库和相对路径。首次关联可能移动仓库内的副本，已受管的本地链接需先解除；已有物理来源坐标的资源可以原地重新关联。
3. 「检查更新」比对已关联资源的实际文件内容，结果显示在对应资源旁。点击「只看差异」可以隐藏未检查或一致的资源。内容一致但版本记录过期时，也会提示待对齐。
4. 点击组标题或详情中的「预览更新」查看该来源组，确认差异后，可选择部分资源或全选可拉取项。所选内容以上游为准，本地正文差异会被覆盖。内容一致时只对齐版本记录。上游已移除或存在冲突的资源会保留。
5. 「全部拉取」在确认后更新关联资源。两种类型同时出现时，默认只勾选 Skill。搜索或筛选后「拉取筛选项」只更新命中的资源。多选时「拉取所选」以所有勾选项为准，包含先前跨筛选勾选的项目。批量拉取跳过冲突和缺失资源，不自动导入新增项。更新保留本地用途、标签和分配，旧文件及元数据备份在 `.local/upstream-backups/`。

已关联 GitHub 的正文请通过仓库提交 PR 维护。需要保留手工修改时，可暂时不拉取。长期自行维护时，选中资源并在分组管理中转为本地维护，即可编辑正文并停止原上游拉取。也可先在 GitHub 建立自己的 fork，再通过分组管理将同一来源的资源切换到 fork，之后拉取以该 fork 为准。切换维护方式保留现有文件路径和已安装的链接。

检查和预览只读取内容并使用临时缓存。已链接的资源在确认写入后立即生效。预览有效期为一小时。GitHub 下载指定提交的仓库归档，压缩包上限为 256 MiB，解压内容上限为 512 MiB，单文件上限为 100 MiB。下载的脚本不会由更新器执行。

## 查看 Skill 调用统计

分配管理支持 15 个工具。调用统计目前可解析 Codex 和 Claude Code 的本机会话日志。打开「调用统计」，先显示上次结果，再检查变更过的日志。工具运行期间可以点「刷新统计」读入新记录。

「今天」从本机当天零点算起，「近 24 小时」从当前时刻往回算满 24 小时。两者按小时展示趋势，点击排行中的 Skill 可查看逐次使用时间。「近 7 天」和「近 30 天」按日展示趋势，「全部时间」按月展示趋势。概况、趋势、排行和明细共用时间、工具、项目、上游和名称筛选条件。勾选「显示无记录 Skill」可检查哪些资源还没有记录。

- **明确调用**来自客户端的 Skill 选择、结构化命令或 Skill 工具调用。
- **读取 SKILL.md** 是使用线索。只识别直接读取单个技能文件的记录。普通文字提及、资源库浏览、分配和链接操作均不会增加次数。
- 同一轮里的同一 Skill 只计一次，明确调用优先。没有轮次标识时使用事件标识或时间去重。已知失败、无法匹配到库内资源的记录不计入排行。没有记录的 Skill 仍有可能在日志覆盖范围之外使用过。

应用读取本机配置的 Codex 目录中的 `sessions/` 和 `archived_sessions/`，以及 Claude Code 目录中的 `projects/`。只解析已有的 JSONL 日志，不安装钩子。统计索引保存在 Git 忽略的 `.local/usage.sqlite`，不保存对话正文、命令或原始会话路径。删除日志后刷新会移除相应统计，换机后按新设备的日志重新计算。

## 链接位置

[完整的 15 工具路径表](docs/tool-paths.md)列出了全局和项目默认位置。下表举例说明 Skill 与子代理的区别。

| 资源 | 全局默认位置 | 项目根目录下 |
| --- | --- | --- |
| Codex Skill | `~/.codex/skills/<name>` | `.agents/skills/<name>` |
| Claude Code Skill | `~/.claude/skills/<name>` | `.claude/skills/<name>` |
| Codex Subagent | `~/.codex/agents/<name>.toml` | `.codex/agents/<name>.toml` |

Skill 使用目录链接。Subagent 使用文件链接，TOML 仅可分配给 Codex。参见 [Claude Code Skills](https://code.claude.com/docs/en/skills) 与 [Claude Code Subagents](https://code.claude.com/docs/en/sub-agents)。

多个工具共用一个目录时，同一资源只创建一条物理链接。取消一个工具的分配后，仍有其他分配的链接会保留。需要隔离时，在客户端支持的范围内配置独立目录。目标路径被其他内容占用或存在分配冲突时，计划会标记冲突。

项目管理以手动选定的开发 Skill 为边界。换机后绑定项目根目录，按「链接计划」恢复已分配的入口。应用不递归导入源代码中的插件、示例和 Agent 运行资源。链接使用当前设备上的绝对路径，避免把链接提交到业务项目。程序不会改写项目的 Git 忽略规则。通过任一链接直接编辑资源会同步改变仓库原件和所有引用该原件的本机位置。已关联上游的文件在拉取时会恢复为上游内容，需要长期修改的资源请先选择自己的维护方式。

## GitHub 与换机

- 建议使用私有仓库。首次发布程序代码需单独通过 Git 完成，例如在核对 `origin` 和提交内容后运行 `git push -u origin main`。桌面应用会拒绝夹带未发布的程序代码。
- 「Git 同步」会显示待上传的 `library/`、`targets/` 文件。点击「检查远端」刷新分支状态，确认后可提交并推送共享资源。拉取只允许快进，若本地有未提交变更或分支分叉，请先在 Git 中处理。
- 另一台设备克隆仓库后，从应用中选择该目录，给已存在的项目 ID 绑定本机目录，再应用链接计划。未绑定的项目不会自动创建。**无需迁移旧设备的 `.local/`。**
- 当源文件路径不变时，Git 拉取的内容会立即通过已创建的软链接生效。新增、取消分配或更换路径后，需要重新预览并应用链接计划。
- GitHub Actions 会根据 `main` 生成只含共享数据的 `catalog.sqlite`，发布到独立的 `catalog` 分支。需要仓库允许 Actions 写入该分支。工作流未启用时，本机仍可从资源文件和 TOML 正常工作。
- 删除未分配且未链接的资源会把本机文件移到 `.local/trash/`。发布前请检查凭证、隐私内容和第三方许可，程序只拦截常见风险文件及部分凭证格式。

## 从源码构建

开发机安装 Git、uv、Python 3.11+、Node.js 22.12+（带 npm）及当前稳定版 Rust。按 [Tauri 2 环境要求](https://v2.tauri.app/start/prerequisites/) 准备 macOS 命令行开发工具、Windows C++ Build Tools 或 Linux 系统依赖。进入本仓库根目录执行以下命令，Windows 下可以把 `python3` 换成 `py -3`。

```sh
python3 run.py             # 首次构建并打开当前仓库，之后复用已构建的程序
python3 run.py --rebuild   # 更新源码后重新构建并启动
python3 run.py --build     # 仅构建当前平台的安装包
```

脚本使用锁文件准备依赖，使用 uv 的 Python 3.13 和 PyInstaller 打包内置引擎，然后执行隔离自检、TypeScript 检查和 Tauri 发布构建。程序包位于 `frontend/src-tauri/target/release/bundle/` 下的 `macos/`、`nsis/` 或 `deb/`。更新安装包前请退出运行中的旧版本。CI 在三个系统上分别构建，安装包可在对应工作流运行的 Artifacts 中下载。

## 开发与验证

从仓库根目录开始。完整 Python 测试会在临时目录内验证创建与回滚链接。

```sh
uv run --project backend --frozen pytest backend/tests
uv run --project backend --frozen ruff check backend/hub backend/tests run.py
python3 run.py --build
npm --prefix frontend test
cargo test --manifest-path frontend/src-tauri/Cargo.toml --release --locked --features tauri/custom-protocol
```

在 `backend/` 目录下也可以使用 CLI。将示例参数替换成预览返回的版本号和操作键。可重复指定 `--key`。

```sh
uv run --frozen python -m hub plan
uv run --frozen python -m hub apply --revision REVISION --key KEY
uv run --frozen python -m hub snapshot --output ../.local/catalog.sqlite --commit working-tree
```

详细数据模型、配置示例和故障处理见 [架构文档](docs/architecture.md)。
