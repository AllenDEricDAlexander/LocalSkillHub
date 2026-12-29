---
name: stellar-ui-motion
description: 为星垣网页和可视化选择或排查动效方案。适用于数字滚动、列表过渡、滚动联动、拖动插值、Canvas 或 SVG 场景，以及在 Anime.js、GSAP、Motion、Konva、Lottie、Motion Canvas 和 Remotion 之间选择实现时。
---

# 星垣动效与可视化

先确定用户需要的是可打断的界面反馈、交互图形，还是按帧输出的视频。记录触发动作、初末状态和打断后的目标。业务页优先沿用 web-shared 与 antd 内置反馈。简单过渡用项目已有样式，避免对同一属性重复驱动。下列工具按已有依赖与任务选择。

## 交互动效

| 需求 | 选择与落地检查 |
| --- | --- |
| 局部数字变化 | [NumberFlow](https://github.com/barvian/number-flow) 适合计数和金额。固定小数位、货币及负号显示，避免宽度跳动。屏幕阅读器只读最终值。动画数值不能参与计算 |
| 组件进入、退出与重排 | [Motion 指南](../motion-animate/SKILL.md) 适用于 React 声明式过渡。用业务 ID 保持元素身份。检查快速反向操作时是否从当前位置继续 |
| 多元素时间轴 | [Anime.js](https://github.com/juliangarnier/anime) 可编排 DOM 与 SVG 的分段动画，先对照锁定主版本。复杂时序和滚动联动可查 [GSAP 时间轴](../gsap-timeline/SKILL.md) 与 [ScrollTrigger](../gsap-scrolltrigger/SKILL.md) |
| 滚动联动 | 先找真实滚动容器。需要惯性滚动且已有 [Lenis](../lenis/SKILL.md) 时，确保帧循环只有一个来源，保留锚点、键盘、嵌套滚动及原生触摸 |
| 连续改目标或补间 | [Ola](https://github.com/franciscop/ola) 适合不断更新目标值，[Shifty](https://github.com/jeremyckahn/shifty) 提供可组合的插值与缓动，[TweenJS](https://github.com/CreateJS/TweenJS) 适配已有 CreateJS 时间轴。以时间戳计算进度，切勿按固定刷新率累加 |

## 图形与输出

- 需要对象拾取、拖动和变形控制的 Canvas 编辑器可参考 [Konva](https://github.com/konvajs/konva)。区分舞台缩放、设备像素比和业务坐标，拖动结束后才提交历史记录。二维矢量绘制见 [Two.js](../two-js/SKILL.md)，Web 组件与 3D 场景见 [LUME](https://github.com/lume/lume)。
- 播放已有动画资源时，核对 [Lottie Web](https://github.com/airbnb/lottie-web) 的渲染器、字体与图片路径。按应用前缀加载受信任的资源。不可见时暂停，离开页面销毁实例。
- 解释性动画可选 [Motion Canvas](https://github.com/motion-canvas/motion-canvas) 的时间编排或 [Manim Community](https://github.com/ManimCommunity/manim) 的数学场景。React 视频参见 [Remotion](../remotion-best-practices/SKILL.md)。用帧号与帧率驱动进度，在切点前后检查首尾衔接和总时长。
- 输出动图可参考 [gifenc](https://github.com/mattdesl/gifenc)。核对每帧延时、调色板、透明边缘与循环接缝，逐帧处理以限制内存。

## 交付前

1. 复测快速点击、反向拖动、调整尺寸和 Wujie 重挂载。释放帧回调、时间轴、监听器、观察器及画布资源。一个元素的一项属性只交给一个驱动器。
2. 打开 `prefers-reduced-motion: reduce`，跳过非必要移动并直达最终状态。焦点、键盘操作和业务成功反馈不应依赖动画结束回调。
3. 用真实浏览器对比静止、运动中和完成后的布局。记录长任务、掉帧、重排及滚动干扰的可复现条件。仍有抖动时参考 [布局偏移](../fix-layout-shift/SKILL.md) 和 [动效审查](../improve-animations/SKILL.md)。
