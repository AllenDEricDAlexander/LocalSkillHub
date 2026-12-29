---
name: smartreader-ui-layout
description: 为 SmartReader 桌面科研阅读器设计、实现或评审工作区布局、信息层级、间距、多栏分屏、窄窗适配与三主题视觉质量。适用于首页、文献库与右侧论文预览、PDF 阅读器与抽屉、双 PDF 并排对比、Markdown 书稿工作台及设置页的布局调整。
---

# SmartReader 工作区布局与视觉验收

## 开始前

- 查阅根目录 `AGENTS.md`、`README.md` 及目标模块的相邻组件与 `.test.tsx` 测试。以 `package.json` 和 `bun.lock` 已锁定依赖为准。
- 优先复用现有壳层与公共原语：文献表格复用 `src/components/book-list/BookList.tsx`，设置分组复用 `src/settings/SettingsPrimitives.tsx`，阅读器侧栏复用 `src/reader/ReaderDrawer.tsx`，模态弹窗按工作区复用 `LibraryDialog`、`BookDialog` 或 `HomeActionNotice`。
- 先明确用户当前所处的工作区、核心操作、首屏必见信息以及窗口缩放时的折叠策略，再调整细节样式。局部改动不得破坏既有标签栏（首页 / 阅读标签 / 设置标签）与侧栏导航。

## 工作区结构与布局模式

| 场景 | 既有结构与复用约定 |
| --- | --- |
| 桌面主壳层与标签页 | `ReaderApp` / `ReaderTabs` 管理首页、多篇 PDF 阅读标签与独立设置标签（支持 `Ctrl+Tab` / `Ctrl+Shift+Tab` 切换并保留草稿）。局部改动保持顶栏与状态栏高度稳定。 |
| 首页与文献库表格 | 左侧分类目录（`HomeSidebar` / `LibraryFolderTree`）+ 主区 `BookList` + 右侧独立 `PaperPreview`。窗口变窄时切换为分类选择器与上下布局，避免预览面板遮挡文献表格。 |
| PDF 阅读与侧边抽屉 | `ReaderToolbar` + `ReaderLeftPanel` + PDF 画布主区 + `ReaderDrawer`（目录 `PdfOutlineDrawer`、AI 助手 `ReaderAiDrawer`、文档信息 `ReaderDocumentInfoDrawer`）+ `ReaderStatusBar`。优先保障 PDF 阅读区的有效可视面积。 |
| 双 PDF 并排对比与书稿分屏 | `CompareWorkspace` / `LibraryCompareWorkspace` 两侧独立选文、定位与缩放；`ManuscriptWorkspace` 支持目录树 +「编辑 / 源码 / 预览 / 分屏」四态切换，嵌套弹性容器必须设置 `min-width: 0` / `min-height: 0` 防止溢出。 |
| 设置与表单弹窗 | 设置页统一使用 `SettingsGroup`、`SettingsRow`、`SettingsSwitch`、`SettingsBadge` 组织分组与说明；短流程确认与表单编辑使用 `LibraryDialog`、`BookDialog` 或 `HomeActionNotice`。 |

功能界面直接呈现文献数据、筛选与可执行操作，避免无实质信息量的营销欢迎语或装饰性占位控件。保留字段来源提示（如“本地文献库”、人工维护标记、加密锁定标记）、危险操作后果说明（如删除库内副本保留磁盘原文件）及完整的无障碍标签。

## `--sr-*` 主题 Token、间距与排版

- 全局颜色、圆角、阴影与边框统一取自 `src/app/styles.css` 定义的 `--sr-*` CSS 变量（如 `--sr-bg`、`--sr-surface`、`--sr-surface-elevated`、`--sr-surface-muted`、`--sr-border`、`--sr-text`、`--sr-text-secondary`、`--sr-text-muted`、`--sr-primary`、`--sr-danger`、`--sr-radius` 等），禁止在组件 CSS 中硬编码只适配单一底色的十六进制颜色。
- 所有布局与样式必须同时兼容 **亮色（`light`）、暗色（`dark`）、护眼色（`eye-care`）** 三套主题（见 `src/preferences/themeOptions.ts` 与 `:root[data-theme="..."]`）。局部使用 `@ant-design/x` / `antd` 的 AI 视图需通过 `ThemeConfig` 同步映射当前 `--sr-*` 语义色。
- 用邻近间距表达强关联，用分组留白表达模块层级；父容器优先通过 CSS Grid / Flexbox 的 `gap` 控制同级元素间距，避免子项外边距叠加。长标题、DOI、本地路径、期刊名需同时验证单行省略（带 `title` 或完整展开方式）与多行换行表现。

## 窗口缩放与交互状态

- 按桌面窗口实际可调宽度设计：同时考虑侧栏展开、右侧预览或抽屉打开后的剩余主区宽度。工具栏按钮、搜索框与批量操作栏在窄窗口下换行或收起进 `BookListMenu` 后，仍须可完成检索、翻页和核心操作。
- 完整覆盖正常、加载中、空库/空搜索结果（如 `ReaderEmptyState`）、错误可重试（如 `ReaderErrorState`、密码输入 `PdfPasswordPrompt`）以及**加密文件夹锁定态**（隐藏标题与摘要明文、展示锁定状态与解锁入口）。
- 保持自然的 `Tab` 焦点顺序与清晰焦点环（`--sr-outline` / `:focus-visible`），纯图标按钮（`lucide-react`）必须提供准确的 `aria-label`，状态区分不能仅依赖颜色。

## 视觉与工程验收

1. 运行 `bun run typecheck` 与相关 Vitest 测试（`bun run test`），确认结构调整未破坏既有语义选择器与键盘行为。
2. 在可用桌面窗口（`bun run tauri`）或开发预览中依次切换 **亮色 / 暗色 / 护眼色**，检查对比度、边框层次、抽屉与浮层裁切、非预期水平滚动条及窄窗回退布局。
3. 走通一次完整键盘路径（`Tab`、`Shift+Tab`、`Enter`、`Escape`、菜单方向键），确认弹窗与抽屉关闭后焦点准确回到触发控件。

## 官方设计参考

以下六套官方设计规范用于指导空间层级与多栏自适应诊断，具体实现服从 SmartReader 既有的 `--sr-*` 主题与公共组件：

- Apple Human Interface Guidelines — 桌面窗口分栏、内容优先级与动态文本适配。[Layout](https://developer.apple.com/design/human-interface-guidelines/layout)
- Google Material Design 3 — 列表—详情、辅助面板与不同窗口宽度下的标准布局流转。[Canonical layouts](https://m3.material.io/foundations/layout/canonical-examples/overview)
- Microsoft Fluent 2 — 桌面生产力工具的间距尺度、面板层级与密度控制。[Layout](https://fluent2.microsoft.design/layout)
- IBM Carbon Design System — 高信息密度表格与元数据的间距 Token 体系。[Spacing](https://carbondesignsystem.com/building-blocks/foundations/spacing/overview)
- Atlassian Design System — 组件内、组件间与工作区分区三级留白一致性。[Spacing](https://atlassian.design/foundations/spacing/)
- Ant Design — 复杂工作台交互规范与 AI 会话容器参考（局部适配 `src/ai/`）。[Layout](https://ant.design/docs/spec/layout/)
