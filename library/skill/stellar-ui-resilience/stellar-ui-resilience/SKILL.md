---
name: stellar-ui-resilience
description: 处理星垣前端的请求重试、断点续传、渲染异常、上传失败、保存反馈、输入校验、撤销与会话超时。也适用于核对 React Query、Uppy、Zod、Fuse、Zundo、ThumbHash、Sonner 等已有实现的边界和失败路径。
---

# 前端异常与恢复

先沿“用户操作 → 本地状态 → 请求 → 服务端结果 → 用户可见反馈”定位中断点。记录租户、身份、查询参数和请求先后关系，测试数据使用虚构内容。按目标仓库锁定版本和既有组件实现核对 API。以下链接用于选型和查证。

## 请求与会话

- 优先使用现有共享请求客户端、`PageState` 及 [TanStack Query](https://github.com/TanStack/query)。区分首次加载、无数据、刷新中、失败和权限不足。检查查询键是否隔离租户、身份、分页和筛选。变更身份、切页或卸载后取消旧请求或丢弃过期响应。
- 只对可恢复的读取错误做有限重试并提供人工重试。401 进入既有会话过期流程，403 呈现无权限。网络断开或写入超时表示结果未知，先用业务查询核对，避免重复扣款、创建或发布。
- [React Error Boundary](https://github.com/bvaughn/react-error-boundary) 适合限制子树渲染错误影响。事件处理与请求失败走各自的错误路径。重试时重置出错条件，避免无限重挂载。
- [React Idle Timer](https://github.com/SupremeTechnopriest/react-idle-timer) 可辅助提示空闲、协调多个标签页。以天权和 Portal 的会话状态为准。切换租户或退出时清理计时器、订阅、请求和只属于旧身份的数据。

## 保存、搜索与撤销

| 场景 | 处理办法 |
| --- | --- |
| 保存反馈 | 优先使用现有 antd 反馈上下文。已使用 [Sonner](../ask-sonner/SKILL.md) 或 [React Hot Toast](https://github.com/timolins/react-hot-toast) 的独立前端按操作 ID 更新同一条提示。只在服务端确认后显示成功。失败时保留输入和可重试入口 |
| 表单 | 先检查 `Form.Item` 和接口约束。已引入 [Zod](https://github.com/colinhacks/zod) 时在数据边界解析，并把嵌套错误定位到字段。区分缺失、空字符串、零和非法值。保留服务端校验反馈 |
| 模糊搜索 | [Fuse.js](https://github.com/krisk/Fuse) 适合对完整、有权限的本地集合加权检索。查询服务端分页结果时，不把当前页命中数当作总数。清空关键词恢复原有顺序 |
| 撤销与重做 | [Zundo](https://github.com/charkour/zundo) 适用于已有 Zustand 的编辑状态。按一次业务动作合并连续输入，限制历史深度，排除凭据和临时网络状态。服务端已生效的写入需要业务撤回能力 |

## 文件与媒体

- 使用现有 `Upload` / `Upload.Dragger`。已有 [React Dropzone](https://github.com/react-dropzone/react-dropzone) 时把选择、拒绝原因和上传进度分开，保留键盘选择文件的入口。前端筛选不能代替服务端校验。
- 断点续传先查服务端协议与会话有效期。确认支持 tus 或分片上传后参考 [Uppy](../uppy/SKILL.md)。恢复前检查文件身份、上传会话与当前租户，按服务端确认进度恢复。取消后停止重试并回收预览 URL。
- [ThumbHash](https://github.com/evanw/thumbhash) 需要可用的占位数据。先预留图片尺寸，加载失败提供回退。[Boring Avatars](https://github.com/boringdesigners/boring-avatars) 用非敏感的稳定种子在本地生成占位头像。旁边已有用户名时避免重复播报。

## 检查恢复路径

用 Vitest 与 Testing Library 控制两个请求的完成顺序，确认旧响应晚到时不能覆盖新结果。按改动覆盖断网恢复、重复提交、403、表单失败、上传中断或租户切换。记录最终页面、请求次数与服务端可见结果，区分模拟测试和真实接口验收。
