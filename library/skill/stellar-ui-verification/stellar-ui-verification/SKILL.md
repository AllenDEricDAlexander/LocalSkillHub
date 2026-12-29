---
name: stellar-ui-verification
description: 验收星垣业务页面、Portal 微前端和组件的视觉状态、键盘可用性、无障碍与异常恢复。需要组织 Storybook 状态、axe-core 扫描、Playwright 浏览器回归或定位 Trace 失败时使用。
---

# 星垣页面验收

## 选择能证明结果的检查

| 要确认的行为 | 推荐路径 |
| --- | --- |
| 数据、权限、表单、请求竞态 | 在目标应用用 Vitest 和 Testing Library 按角色与可访问名称查找控件，断言可见结果及请求次数。空列表、无权限和网络错误分别造数据 |
| 组件隔离展示 | 项目已配 [Storybook](https://github.com/storybookjs/storybook) 时，沿用现有 CSF 和测试配置。按锁定版本选择 [编写场景](../storybook-write-stories/SKILL.md) 与 [运行测试](../storybook-test-stories/SKILL.md)。这组 CLI 指南面向 Storybook 11 及以上 |
| 页面级检查 | 先看 `ui-e2e-tests/README.md` 与 `ui-e2e-tests/docs/UI-AUTOMATION-SPEC.md`。使用项目已安装的 [Playwright](https://github.com/microsoft/playwright)，在实际 Portal 里验证跳转、挂载、重新进入与返回 |
| 自动化无障碍检查 | 目标已有 [axe-core](https://github.com/dequelabs/axe-core) 时，在页面稳定、弹窗打开和错误出现后分别运行。按规则 ID、元素和复现步骤归类，单独处理需人工判断的结果 |

## 一次完整的检查

1. 明确当前操作的入口、预期变化和禁止出现的副作用。对缺陷先复现。使用允许的本地或测试环境，检查目标域名与应用路径前缀，避免输出登录凭据、会话和完整网络载荷。
2. 在宽屏与窄屏分别检查工具栏换行、列表局部滚动、抽屉裁切、图标名称、中英文长文本以及加载前后的布局偏移。页面结构参见 [布局与视觉验收](../stellar-ui-layout/SKILL.md)。
3. 用 Tab、Shift+Tab、Enter、方向键和 Escape 完成主要路径。检查可见焦点、弹窗焦点范围与关闭后的返回位置。确认错误与字段关联，状态不能仅凭颜色区分。启用减少动态效果后仍能完成操作。
4. 对微前端重复进入、离开，再切换允许的测试身份，检查重复监听、过期请求回流、焦点丢失和错误提示重复。定位时优先等待业务可见条件，避免固定延时。
5. 核心路径按项目指引在 `ui-e2e-tests` 运行 `npm run typecheck` 和适用的 `npm run test:smoke` 或 `npm run test:auth`。失败时用 [Trace 指南](../playwright-trace/SKILL.md) 定位首次偏离预期的操作。报告已执行的用例、环境、实际结果和剩余缺口。

未接入 Storybook 或 axe-core 时，先执行已有的组件测试和真实键盘检查，注明未执行的扫描。引入新测试依赖属独立工程改动。自动扫描通过不能替代人工判断阅读顺序、提示是否清晰和业务任务能否完成。
