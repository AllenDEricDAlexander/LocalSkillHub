---
name: smartreader-ui-resilience
description: 处理 SmartReader 本地优先桌面端的异步竞态、SQLite revision 冲突、加密文件夹锁定清理、AI 流式取消与回退、文件拖入与大小限制、外部文件变更防覆盖及表单校验恢复。
---

# SmartReader 异常恢复、数据边界与竞态隔离

沿「用户操作 → 前端会话状态 → Tauri IPC / 本地存储或兼容 HTTP → SQLite 事务 / 文件系统 → 界面反馈」逐段核查失败与中断路径。测试统一使用合成数据或 `scripts/qa/` 夹具，严禁在错误提示或日志中暴露 API Key、解锁密码或加密文献明文。

## 本地存储、加密锁定与异步竞态

- **SQLite 原子提交与 `revision` 校验**：文献库状态与 PDF BLOB 通过 `src/library/` 与 `src-tauri/src/library_storage.rs` 提交，遇到 `revision` 冲突时不得静默覆盖新数据，应保留用户未提交的输入并给出明确刷新或重试引导。
- **加密文件夹锁定即刻清理**：文件夹加密（PBKDF2-SHA-256 + AES-256-GCM）一旦触发锁定、移除或忘记密钥，必须同步关闭对应阅读标签页、撤销 `BlobUrlCache` 中的 Blob URL、清理 `PdfByteCache` 内存字节与解锁态向量，并**丢弃锁定前已发出但迟到的 PDF 读取、索引提取或 AI 回答**。加密文献不得写入公开向量缓存或远端 Milvus，笔记导出途中触发锁定须立即中止并清理未完成文件。
- **标签切换与草稿保护**：
  - PDF 自定义目录（`PdfOutlineEditor`）在切换阅读标签时保留草稿，关闭文档前提示未保存修改，且只写入 SmartReader 记录，绝不修改原始 PDF。
  - 设置标签页保留未保存草稿，外部设置更新仅合并到未编辑字段。
  - 书稿编辑（`src/manuscripts/`）自动保存前若检测到磁盘外部改动，必须阻止静默覆盖并提供另存副本或重新载入选项。
- **AI 请求取消、回退与安全错误**：流式对话支持随时取消且不将残缺回答写入历史；服务端以 `400/404/405/406/422/501` 拒绝流式或返回非事件流时自动回退一次非流式请求，鉴权/限额/网络错误直接上报且不重复计费；对话区错误提示不得回显可能包含论文摘录的服务端原始报错或密钥。
- **子树错误隔离**：复杂视图（如 PDF 渲染桥、Mermaid/KaTeX 预览、超图面板）发生渲染异常时，参考 [React Error Boundary](https://github.com/bvaughn/react-error-boundary) 隔离在局部面板并提供重试重置，避免白屏摧毁整个工作台。空闲状态与多处计时管理可参考 [React Idle Timer](https://github.com/SupremeTechnopriest/react-idle-timer)（如 `useReadingTime` 仅统计实际前台阅读时长）。

## 文件导入、校验、搜索与撤销

| 场景 | SmartReader 规范与参考方案 |
| --- | --- |
| 文件选择与拖入导入 | 复用 `src/platform/dropZone.ts`、`nativeFileDrop.ts`、`browserFilePicker.ts` 与 `pathFilters.ts`。严格执行边界：目录递归不跟随符号链接；单份 PDF 上限 128 MiB 并按 SHA-256 去重；书稿单文本上限 4 MiB、整书 2,000 文件 / 32 MiB、单图 20 MiB、单次导出 256 MiB，导出只创建新文件不覆盖已有文件。分层校验可参考 [React Dropzone](https://github.com/react-dropzone/react-dropzone)，大文件分片续传协议仅在未来接入远端上传时参考 [`$uppy`](../uppy/SKILL.md) |
| PDF 加载与密码恢复 | 区分文件缺失（`missing` 标记）、超时、损坏、无文本层扫描件（不误标为已完成全文识别）与需要密码（`PdfPasswordPrompt` 输入原密码后可重试索引，已导入文件保留） |
| 保存与批量操作反馈 | 只在持久化或文件写入真正完成后提示成功；批量取消收藏、移动分类或导出部分失败时，保留失败项选中状态并明确列出重试入口。通知去重模式可参考 [`$ask-sonner`](../ask-sonner/SKILL.md) 或 [React Hot Toast](https://github.com/timolins/react-hot-toast) |
| 输入与配置边界校验 | 校验 Base URL（自动补全惯例 `/v1` 与防重复追加 `/chat/completions`）、页码校正偏移、会话/分组命名（1–100 字符、同名防重）及导出文件名；改变服务地址时自动清除旧凭据防止泄漏到新端点。结构化边界解析可参考 [Zod](https://github.com/colinhacks/zod) |
| 本地检索与历史撤销 | 跨文献检索走本地倒排索引 / FTS5 + Rust HNSW RRF 混合检索，未解锁加密会话不建明文索引、不参与搜索；清空搜索词恢复原有分组折叠与置顶顺序（轻量内存列表模糊匹配可参考 [Fuse.js](https://github.com/krisk/Fuse)）。编辑器撤销历史与动作合并策略可参考 [Zundo](https://github.com/charkour/zundo) |
| 缩略图与默认头像 | 封面/插图预留尺寸并在缺失时提供清晰回退（占位编码参考 [ThumbHash](https://github.com/evanw/thumbhash)）；账号本地默认头像生成可参考 [Boring Avatars](https://github.com/boringdesigners/boring-avatars) 且使用非敏感种子 |

## 验证恢复路径

用 Vitest + Testing Library 人为控制异步 Promise 完成先后，断言：
1. 切换文档、切换 AI 会话或触发文件夹锁定后，晚到的旧响应不会污染当前视图或缓存；
2. 保存失败、拖拽持久化失败或批量操作部分失败时，界面回滚到原顺序/保留草稿并展示可操作的重试反馈；
3. 涉及知识库向量重建、加密清理与持久化恢复时，运行 `bun scripts/qa/verify-knowledge.ts` 或 `bun scripts/qa/verify-workflow.ts` 做端到端核对。
