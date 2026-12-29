---
name: smartreader-ui-components
description: 在 SmartReader 中选择、复用或评审表格、浮层菜单、对话框、设置控件、抽屉、拖拽排序、命令快捷键、图标与 AI 对话组件。需要判断现有公共组件能否覆盖需求，或比较 cmdk、dnd-kit、DayPicker、Embla、Floating UI、TanStack Table、Recharts 等方案时使用。
---

# SmartReader 界面组件选型与公共组件复用

## 先核对现有公共组件

动手编写新控件前，先查看 `package.json`、`bun.lock` 与同域页面实现，**优先通过现有公共组件的 props、适配器与插槽组合完成需求**。提及第三方方案仅代表在确有缺口时可参考其交互模式；未经用户同意，不得擅自安装新的 npm UI 库或替换既有组件体系。

### 项目既有公共组件清单

1. **文献与文件列表**：`src/components/book-list/BookList.tsx`、`BookListMenu.tsx`、`bookListAdapters.ts`、`useBookListPagination.ts`（首页最近文件、收藏文件、文献库统一复用）。
2. **设置页控件**：`src/settings/SettingsPrimitives.tsx`（`SettingsGroup`、`SettingsRow`、`SettingsSwitch`、`SettingsBadge`，内置 `label` 与 `aria-describedby` 无障碍关联）。
3. **模态对话框**：文献库 `src/library/LibraryDialog.tsx` 与 `LibraryActionDialog.tsx`、书稿 `src/manuscripts/BookDialog.tsx`、确认提示 `src/home/HomeActionNotice.tsx`，以及领域弹窗 `BookmarkEditorDialog`、`TagCreateEditDialog`、`PdfPasswordPrompt`。
4. **阅读器抽屉与状态**：`src/reader/ReaderDrawer.tsx`（含 IME 输入态 `Escape` 保护）、`ReaderEmptyState.tsx`、`ReaderErrorState.tsx`、`SelectionMarkupMenu.tsx`、`ViewControls.tsx`。
5. **主题、快捷键与图标**：`src/preferences/ThemeSwitcher.tsx`（亮色 / 暗色 / 护眼色）、`src/commands/commandRegistry.ts` + `shortcutController.ts`、`lucide-react` 图标集。
6. **局部 UI 库边界**：`@ant-design/x` 与 `antd` 当前仅在 `src/ai/AiAssistant.tsx` 等 AI 问答视图中桥接 `--sr-*` 主题使用；常规阅读器、文献库、书稿与设置页保持原生语义控件 + `--sr-*` 样式，不得强行铺开整套 `antd` 或引入 `shadcn` / `Tailwind`。

## 按交互场景选型

| 任务 | 在 SmartReader 中先做什么 | 需要专用能力时的参考 |
| --- | --- | --- |
| 文献与文件表格 | 复用 `BookList` + `useBookListPagination` + `bookListAdapters`，保持每页 10/20/50 条、表头全选当前页与跨页批量提示一致 | 仅在确需无样式复杂虚拟化数据网格时参考 [TanStack Table](../tanstack-react-table-getting-started/SKILL.md)（v9 指南） |
| 浮层菜单与选区工具条 | 行级操作复用 `BookListMenu`，PDF 划词复用 `SelectionMarkupMenu`（均用 `createPortal` 处理视口翻转、外部点击/滚动关闭与方向键导航） | 复杂多层锚定定位参考 [Floating UI](https://github.com/floating-ui/floating-ui) 的偏移、翻转与监听释放策略 |
| 拖拽与层级排序 | 复用已安装的 `@dnd-kit/react`（参考 `src/manuscripts/ChapterTree.tsx` 及 AI 置顶会话/分组排序）。必须使用稳定业务 ID，提供焦点手柄上下方向键替代操作，保存失败恢复原序 | [dnd kit](https://github.com/clauderic/dnd-kit) 的传感器激活阈值与键盘无障碍模式 |
| 命令搜索与快捷键 | 在 `commandRegistry.ts` 注册命令，由 `shortcutController.ts` 与 `ShortcutSettings.tsx` 统一管理快捷键覆盖与冲突提示，搜索复用 `GlobalSearchPanel.tsx` | 组合命令面板与分组键盘导航可参考 [cmdk](https://github.com/dip/cmdk) 的焦点管理模式 |
| AI 对话与流式消息 | 复用 `src/ai/AiAssistant.tsx` 已接入的 `@ant-design/x`（`XProvider`、`Bubble`、`Prompts`、`Welcome`）及 `ThinkingBlock`、`AiMessageFooter`、`AiTokenUsage`、`HypergraphPanel` | 查组件 API 与 Token 用 [`$ant-design`](../ant-design/SKILL.md) / [`$antd`](../antd/SKILL.md)，AI 交互范式参考 [`$affectui`](../affectui/SKILL.md) |
| 密码与分槽输入 | PDF 解锁与加密文件夹密码优先使用现有 `PdfPasswordPrompt`、`LibraryActionDialog` 及 `PasswordForm`，避免将密码或 API Key 写入日志 | 一次性验证码分槽交互可参考 [Input OTP](https://github.com/guilhermerodz/input-otp) |
| 日期、轮播与图表 | 优先用原生语义输入或轻量 SVG/CSS（如 `AiUsageSettings` 用量展示、阅读进度条）。明确指标单位、零值与空态 | 复杂日期范围参考 [DayPicker](https://github.com/gpbl/react-day-picker)，手势轮播参考 [Embla](https://github.com/davidjerleke/embla-carousel)，统计图表参考 [Recharts](https://github.com/recharts/recharts) |
| 图标、字体与渲染资源 | 图标统一按需从 `lucide-react` 导入并给纯图标按钮加 `aria-label`；离线中文字体与 PDF.js CMap/标准字体走 `src/library/assets/` 与 `public/` 本地资源 | [Lucide](https://github.com/lucide-icons/lucide) 图标语义，自托管字体裁剪参考 [Fontsource](https://github.com/fontsource/fontsource) |

## 验证选择

- 说明复用了哪些既有组件、扩展了哪些 props，避免出现重复的弹窗基座、分页器或菜单定位逻辑。
- 用 Vitest + Testing Library 按 `role` 与可访问名称验证打开、选择、键盘操作（`Tab` / 方向键 / `Escape`）、焦点归还、空态与失败回退。
- 涉及文件拖入、本地持久化或加密锁定时，配合 [`$smartreader-ui-resilience`](../smartreader-ui-resilience/SKILL.md) 核查边界。
