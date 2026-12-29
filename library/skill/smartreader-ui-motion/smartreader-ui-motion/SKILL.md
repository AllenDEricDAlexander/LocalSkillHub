---
name: smartreader-ui-motion
description: 为 SmartReader 选择、实现或排查界面过渡、拖拽反馈、流式滚动、PDF 视口平滑滚动及可视化动效。适用于抽屉展开、列表排序、AI 流式跟随、Canvas/SVG 图谱，以及在 CSS 过渡、Motion、GSAP、Anime.js、Konva、Two.js 和 Remotion 之间选择方案时。
---

# SmartReader 动效、滚动与可视化

先区分需求属于**桌面阅读器微交互**、**可交互图形/知识超图**还是**独立演示视频导出**。生产力阅读器应克制、跟手且可随时打断：常规状态切换优先使用基于 `--sr-*` 变量的轻量 CSS `transition`（`transform` / `opacity`），避免阻塞 PDF 页面渲染与高频键盘翻页。

## 交互动效与滚动边界

| 需求 | 选择与 SmartReader 落地检查 |
| --- | --- |
| PDF 阅读视口与预渲染 | 严禁在 PDF 主滚动容器叠加接管原生滚轮的平滑滚动库（如盲目套用 [Lenis](../lenis/SKILL.md)），以免干扰 `patches/@react-pdf-viewer%2Fcore@3.12.0.patch` 的前后 20 页离屏预渲染队列、跳页抢占与 `src/viewer/` 渲染代次保护 |
| AI 流式输出滚动跟随 | 保持 `AiAssistant` 既有规则：仅在视口接近底部时自动跟随新 token，用户向上翻阅时立即暂停跟随并提供「回到最新回答」入口，避免强制拉回打断阅读 |
| 抽屉、弹窗与微交互 | 优先使用轻量 CSS 过渡，交互时序与可打断性参考 [`$emil-design-eng`](../emil-design-eng/SKILL.md)。若在特定模块已引入声明式动画可查 [`$motion-animate`](../motion-animate/SKILL.md) |
| 拖拽排序过渡 | 配合 `@dnd-kit/react`（书稿 `ChapterTree`、置顶会话与分组排序），用稳定业务 ID 标识节点，取消拖拽或保存失败立即无抖动回到原位 |
| 数值与进度变化 | 阅读进度、Token 用量与索引计数固定数字排布（如 `font-variant-numeric: tabular-nums`）防止宽度跳动；连续数字翻滚参考 [NumberFlow](https://github.com/barvian/number-flow)，动画值不参与业务计算 |
| 复杂时间轴与插值 | 多节点 SVG/DOM 编排可参考 [Anime.js](https://github.com/juliangarnier/anime) 或 [GSAP 时间轴](../gsap-timeline/SKILL.md)；高频连续目标值插值参考 [Ola](https://github.com/franciscop/ola)、[Shifty](https://github.com/jeremyckahn/shifty) 或 [TweenJS](https://github.com/CreateJS/TweenJS)，统一按时间戳推进进度 |

## 图形、图谱与视频输出

- **知识超图与矢量绘图**：`HypergraphPanel`、Mermaid 图表与批注高亮层需适配亮色 / 暗色 / 护眼色三套主题并正确处理高分屏 DPR 与缩放。需要对象拾取和拖拽变换的 Canvas 画布参考 [Konva](https://github.com/konvajs/konva)，二维矢量图形见 [Two.js](../two-js/SKILL.md)，3D 场景参考 [LUME](https://github.com/lume/lume)。
- **预制动画与动图导出**：播放受信任的本地动画资源可核对 [Lottie Web](https://github.com/airbnb/lottie-web)，隐藏标签页或关闭抽屉时立即暂停/销毁；逐帧编码 GIF 参考 [gifenc](https://github.com/mattdesl/gifenc)。
- **独立宣传或演示视频**：使用 React 制作产品演示视频、字幕或静帧时走 [`$remotion-best-practices`](../remotion-best-practices/SKILL.md)；数学与原理演示动画参考 [Motion Canvas](https://github.com/motion-canvas/motion-canvas) 或 [Manim Community](https://github.com/ManimCommunity/manim)。

## 交付前检查

1. 验证快速连续点击、切换阅读标签页（`ReaderTabs`）、关闭抽屉和窗口缩放时，所有 `requestAnimationFrame`、定时器、`ResizeObserver` / `IntersectionObserver` 与事件监听均已彻底清理。
2. 尊重系统 `prefers-reduced-motion: reduce`：减弱或跳过位移动画并直达最终状态；焦点转移、保存完成和错误提示不得依赖 `transitionend` / `animationend` 回调才能触发。
3. 排查加载与切换时的布局跳动，必要时配合 [`$fix-layout-shift`](../fix-layout-shift/SKILL.md) 与 [`$improve-animations`](../improve-animations/SKILL.md) 审查。
