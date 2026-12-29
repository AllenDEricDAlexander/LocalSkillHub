---
name: stellar-ui-layout
description: 为 Stellar Enclosure 业务控制台设计、实现或评审页面布局、信息层级、间距、栅格、响应式适配与视觉质量。适用于 portal、React Admin 和各业务 Web 应用的列表、表单、详情、仪表盘及多栏工作区调整。
---

# 星垣控制台布局与视觉验收

## 开始前

- 查阅工作区 `AGENTS.md`、`Stellar-Enclosure-COLA/docs/frontend-coding-standard.md` 和目标仓库的 README、相邻页面及测试。以目标应用 `package-lock.json` 锁定的组件版本为准，必要时核对实际导出的类型与实现。
- 优先使用 `@stellar-enclosure/stellar-enclosure-web-shared`。共享组件的公开入口为 `web-sdk/packages/stellar-enclosure-web-shared/src/index.ts`，布局、页面状态、列表和工作台组件已有统一实现。通用控件使用已有的 Ant Design（`antd`），专用交互优先使用项目已经接入的库。
- 明确用户当前的任务、第一操作、需要首屏看到的数据和权限边界。先确定内容结构，再调整视觉细节。局部页面调整应保留既有壳层、导航、交互和主题。

## 页面结构与组件选型

| 场景 | 组件与结构 |
| --- | --- |
| 控制台壳层 | `StellarConsoleApp` / `EnterpriseLayout`，沿用 Portal 宿主与 Wujie 挂载约定。宿主已展示标题时使用 `PageTemplate` 的 `mode="content"` 或 `hideHeader`，适用时直接使用已有工作区布局。 |
| 标准列表 | `WorkspaceList` 配合 `WorkspaceTable`，利用已有筛选折叠、工具栏、顶部分页、列筛选、省略提示及独立表格滚动区域。高频操作和筛选紧邻数据。 |
| 表单与编辑 | `Form`、`Form.Item`、`Input`、`Select` 等标准控件。按业务含义分组，统一标签、控件及错误提示的对齐。短任务可用 `Modal`，保留列表上下文的编辑可用 `Drawer`。 |
| 详情与分析 | `Descriptions`、`Card`、`Tabs`、`Statistic` 以及项目已采用的图表组件。优先展示决策所需的字段、状态和异常，详细信息按需展开。 |
| 左右工作区 | 大空间可以同时展示列表和选中项详情或主要内容和辅助面板。狭窄空间可折叠辅助区或通过抽屉、独立页面承载详情，保留选择和返回上下文。 |

业务页面直接展示数据、筛选与操作。页面副标题、欢迎段落、无实际用途的介绍及宣传文案遵循项目禁用约定。保留字段约束、操作后果、错误反馈和无障碍名称。标准控件沿用共享 SDK 与 `antd`，避免自制替代组件。

## 设计 Token、间距和对齐

- 从共享主题的 `theme/tokens.ts` 与 `theme/ThemeProvider.tsx` 核对现行的 `designTokens`、`AdminThemeProvider` 及目标页面正在使用的 Ant Design 主题。一致地选择颜色、圆角、字号、间距和密度。
- 当前共享源码中的间距为 `xs=8`、`sm=12`、`md=16`、`lg=24`、`xl=32`，圆角为 `sm=4`、`md=8`、`lg=12`。按目标锁定版本确认后优先复用这些命名值及标准组件自身的样式。无需把组件内的既有精细间距强行改成页面间距刻度。
- 近距离表达强关联，更大的间距表达分组与层级。检查标题和首项内容是否对齐，同级卡片、字段、按钮的节奏是否一致，关键操作能否被快速发现。通过父层 `Space`、`Flex` 或 `gap` 管理重复项间距，避免组件内部外边距叠加。数据列多时仍需留出足够可读空间。
- 需要栅格时复用 Ant Design 的 `Row`、`Col` 24 栏模型及当前主题。选择符合内容需求的列数和 gutter。内容区可伸缩，避免写死整页尺寸。等宽信息使用等宽栏位，主次信息可以按任务分配不同空间。

## 响应式与交互状态

- 以实际工作区可用宽度设计。内嵌 Portal 侧栏、标签栏和可调面板会减少业务区宽度。沿用壳层提供的断点和布局，使用适用的 `Grid.useBreakpoint()`、响应式栅格、弹性容器与换行。检查嵌套 flex 子项是否需要 `min-width: 0` 或 `min-height: 0`。
- 筛选项与工具栏换行或折叠后仍可完成查询、重置和主要操作。小屏表格使用可控的局部滚动或项目已有响应式模式，避免整页溢出和重要操作被裁切。弹窗、抽屉及浮层要检查实际容器与滚动边界。
- 状态使用 `PageState`、权限组件及既有请求与反馈机制。正常、加载、无数据、失败、部分数据和无权限状态应保持易于理解的内容结构。必要时提供重试或清除筛选入口，不能通过隐藏错误营造成功状态。
- 保持键盘顺序和可见焦点，图标按钮有可访问名称，操作或状态含有可读的文本含义。中文和英文切换、长字段值及文字放大后要保留操作可达性，避免截断无法查看的关键信息。

## 视觉验收

对实际创建或修改的界面，在可用本地或授权测试环境运行页面。使用项目的 Playwright 测试或可用浏览器观察实际渲染，以截图和交互作为视觉证据。桌面常见宽度（如 1440、1280）、较窄工作区和适用的移动宽度（如 390）可作为取样，最终取样应覆盖行为变化的断点。

- 在宿主内及相关独立模式观察导航、页面标题、边界、对齐、间距和主次动作。检查是否存在重复标题、过大空白、非预期水平滚动、文字或浮层截断。
- 按目标业务走一次正常流程，并检查相关空、错误或受限状态。用键盘完成主要交互，验证焦点、弹窗关闭后返回及窄屏操作可达性。遇到确证问题时在任务范围内修复并复测。
- 依据项目要求执行对应的 Vitest/Testing Library 与 lint、typecheck、build 等验证。涉及核心页面、Portal 和登录时按 `AGENTS.md` 与 `ui-e2e-tests/README.md` 选择测试。记录已测试场景、截图或观测结果。环境无法渲染时明确尚未完成的视觉或运行时验证。

## 官方设计参考

以下六套设计规范用于理解通用布局原则和诊断问题。星垣自身已经确定的共享组件、主题和工程规范决定实现，外部规范的具体数值与原生平台组件按需参考。

- Apple Human Interface Guidelines — 根据重要程度安排内容、对齐相关项、适应窗口尺寸与文本变化。[Layout](https://developer.apple.com/design/human-interface-guidelines/layout)
- Google Material Design 3 — 根据可用空间选择内容流、列表与详情、辅助面板等布局，在不同宽度保留任务流程。[Canonical layouts](https://m3.material.io/foundations/layout/canonical-examples/overview) · [Android 官方布局指南](https://developer.android.com/develop/adaptive-apps/guides/canonical-layouts)
- Microsoft Fluent 2 — 间距表达邻近关系、视觉层级和不同密度，采用有规律的空间尺度。[Layout](https://fluent2.microsoft.design/layout)
- IBM Carbon Design System — 使用间距 Token 与统一组间距管理信息密集视图的可读性。[Spacing](https://carbondesignsystem.com/building-blocks/foundations/spacing/overview)
- Atlassian Design System — 区分组件内部、组件之间和区域之间的空间，促进跨页面的一致性。[Spacing](https://atlassian.design/foundations/spacing/)
- Ant Design — 控制台主辅区域的适应性布局、24 栏栅格和共同尺寸体系，与星垣现有技术栈相符。[Layout](https://ant.design/docs/spec/layout/)
