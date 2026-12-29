---
name: stellar-ui-components
description: 在星垣 React 项目中选择或评审命令面板、验证码、日历、轮播、拖拽、浮层、图表、图标与字体等界面组件。需要判断现有 web-shared、Ant Design 能否覆盖需求，或比较 cmdk、dnd kit、DayPicker、Embla、Floating UI、Recharts 等方案时使用。
---

# 星垣界面组件选型

## 先找到可复用的实现

从工作区根目录定位目标包，在它的 `package-lock.json` 查已安装版本，检查相邻页面与测试。用 `web-sdk/packages/stellar-enclosure-web-shared/src/index.ts` 找到组件名，再以消费端已锁版本的导出及类型为准。业务页面先用共享组件，缺少的标准控件用 `antd`。原型、独立官网和业务控制台的技术约束可能不同。

按下表选择路径。提及第三方方案只意味着可以核对它的文档。在业务页引入专用依赖前，说明无法用现有组件组合实现的具体交互和影响范围。

| 任务 | 在当前项目中先做什么 | 需要专用能力时的参考 |
| --- | --- | --- |
| 命令搜索 | 组合现有搜索对话框、`Modal` 和输入组件。只返回当前身份可执行的命令，关闭时把焦点还给触发器 | [cmdk](https://github.com/dip/cmdk) 处理命令分组、键盘导航。已由服务端排名时避免再排一次 |
| 一次性验证码 | 先查锁定版本的 `Input.OTP`。保留前导零，支持一次粘贴、退格、自动填充，避免把输入写入日志 | [Input OTP](https://github.com/guilhermerodz/input-otp) 的分槽显示与真实输入分离 |
| 日期与日历 | 查询区间使用现有 `DatePicker` / `RangePicker`。日期字段保留日历语义，时间点遵循项目 UTC 契约 | [DayPicker](https://github.com/gpbl/react-day-picker) 支持定制日期单元、范围和不可选日期 |
| 拖放、排序 | 先确认是整表、当前分页还是组内排序。用稳定业务 ID 标识元素，支持键盘替代，提交失败恢复原序 | [dnd kit](https://github.com/clauderic/dnd-kit) 的传感器和碰撞检测。按锁文件区分新旧包和示例 |
| 轮播 | 先看 `Carousel`。键盘可操作，拖动与页面滚动互不阻塞，自动轮播能暂停 | [Embla](https://github.com/davidjerleke/embla-carousel) 的拖动、吸附和选择事件 |
| 浮层与菜单 | 复用 `Tooltip`、`Popover`、`Dropdown` 和现有容器。实际测试 Portal、抽屉和表格滚动边界 | [Floating UI](https://github.com/floating-ui/floating-ui) 的偏移、翻转、边界平移和位置更新。关闭时释放监听 |
| 高级表格 | 先用 `WorkspaceList`、`WorkspaceTable`，让筛选、排序、分页各自只有一个数据来源。服务端排序应覆盖整个结果集 | [TanStack Table](https://github.com/TanStack/table) 的无样式表格模型仅用于明确需要它的场景。项目内配套指南面向 v9 |
| 图表与数据提示 | 先查项目图表抽象。展示指标单位、空值与零值，提供可读摘要和键盘可访问的等价数据 | [Recharts](https://github.com/recharts/recharts) 的声明式图表。确认父容器有实际高度，检查页签切换后的尺寸 |
| 图标、字体与样式 | 复用既有图标集、设计 Token、字号与字重。图标按钮提供可访问名称。先核对实际中文字形与回退字体 | [Lucide](https://github.com/lucide-icons/lucide) 按需取图标，[Fontsource](https://github.com/fontsource/fontsource) 按字重自托管。[Tailwind CSS](https://github.com/tailwindlabs/tailwindcss) 仅按目标已有工具链使用，防止全局样式影响微前端 |

## 验证选择

- 列出可直接复用的组件与需要补齐的交互。沿用 `useT(pageCode)` 和已有权限声明。无权限时不要留下可触发写入的快捷键。
- 用 Testing Library 验证主要交互、空态和失败反馈。键盘走一次打开、选择、取消和焦点返回。拖动、浮层定位、滚动和图表尺寸需在真实浏览器验证。
- 拖入文件与上传恢复参见 [上传与状态处理](../stellar-ui-resilience/SKILL.md)。营销页和专用原型可按实际技术栈参考 [shadcn](../shadcn/SKILL.md)、[Magic UI](../magic-ui/SKILL.md)、[affectUI](../affectui/SKILL.md)。
