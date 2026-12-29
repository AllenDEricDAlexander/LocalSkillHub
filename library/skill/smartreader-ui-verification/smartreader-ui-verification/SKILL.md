---
name: smartreader-ui-verification
description: 验收 SmartReader 前端工作区、公共组件与 Tauri 桌面集成的类型安全、视觉主题、键盘无障碍、极端数据及异常恢复。适用于运行 Vitest/Testing Library、核查三套主题、执行 QA 脚本或参考 Storybook、axe-core、Playwright 做验收时。
---

# SmartReader 前端与桌面端分层验收

## 按改动范围选择验证手段

**区分构建通过、单测通过与真实 Tauri 桌面端验收**，在交付报告中如实区分已跑通的层级与未执行的环境检查，不得用 Vite 浏览器壳替代原生 SQLite / 文件系统验收。

| 验证层级 | 执行命令与检查重点 |
| --- | --- |
| 类型与构建门禁 | `bun run typecheck`（必跑）；涉及打包资源、Worker、补丁或动态导入时补跑 `bun run build`（更新依赖后确保 `bun run postinstall` 已同步 `public/` 下的 PDF.js worker、CMap 与标准字体） |
| 组件与业务单测 | `bun run test`（或 `bunx vitest run <目标测试文件>` 先快速定位，再跑相关域全集）。用 Testing Library 按 `role` 与可访问名称查找元素，覆盖正常态、空态、错误重试、键盘操作和异步竞态 |
| PDF 渲染队列补丁 | 修改 `src/viewer/` 或升级 `@react-pdf-viewer` / `pdfjs-dist` 时，核对 `patches/@react-pdf-viewer%2Fcore@3.12.0.patch` 并运行对应渲染队列与隔离层测试 |
| 原生 Rust 与存储 | 涉及 `src-tauri/`、SQLite 迁移、文件命令、HNSW 向量或桌面 AI HTTP 时，运行 `cargo fmt --manifest-path src-tauri/Cargo.toml --check` 与 `cargo test --manifest-path src-tauri/Cargo.toml` |
| 本地知识库与工作流联调 | 涉及文献导入、分类、加密或 RAG 向量检索时，按需运行 `bun scripts/qa/verify-knowledge.ts`，或启动 `bun scripts/qa/mock-ai.mjs` 后运行 `bun scripts/qa/verify-workflow.ts` |
| 真实桌面 GUI 验收 | 通过 `bun run tauri`（或独立 `SmartReader QA.app`）验证原生文件选择/拖放、SQLite 持久化、钥匙串/加密解锁、重启恢复与导出文件生成 |

## 一次完整的界面验收清单

1. **公共组件与三套主题核查**：确认列表、弹窗、抽屉、设置项复用了既有公共组件且全部走 `--sr-*` CSS 变量；依次在 **亮色（`light`）、暗色（`dark`）、护眼色（`eye-care`）** 下检查文字对比度、选中态、危险按钮和浮层阴影。布局规范见 [`$smartreader-ui-layout`](../smartreader-ui-layout/SKILL.md)。
2. **极端数据与窄窗压力测试（配合 [`$break-ui`](../break-ui/SKILL.md)）**：测试超长论文标题、数十位作者、缺失年份/期刊的旧 `desktop:` 路径记录、0 条结果、10 个置顶上限、8 层嵌套分类、加密锁定态以及窄窗口下的工具栏与右侧预览折叠。
3. **全键盘与输入法路径**：使用 `Tab`、`Shift+Tab`、`Enter`、`Space`、方向键、`Escape` 及 `Ctrl+Tab` / `Ctrl+Shift+Tab` 走通核心路径：
   - `LibraryDialog`、`BookDialog`、`HomeActionNotice` 打开时焦点落入预期控件，关闭后回到触发按钮，`busy` 时阻止误关；
   - `ReaderDrawer` 在中文 IME 组合输入（`isComposing` / `keyCode === 229`）按 `Escape` 时只取消候选词而不误关抽屉；
   - `@dnd-kit/react` 拖拽手柄支持键盘聚焦与上下调整顺序。
4. **专项工具边界**：项目当前以 Vitest + Testing Library + `scripts/qa/` 为主。若未来或独立分支按需接入了 [Playwright](../playwright-cli/SKILL.md)（含 [`$playwright-trace`](../playwright-trace/SKILL.md)）、[Storybook](../storybook-write-stories/SKILL.md) 或 [axe-core](https://github.com/dequelabs/axe-core)，先核对本地锁定的实际版本再运行，不得为做单次检查擅自往仓库写入新测试框架依赖。
