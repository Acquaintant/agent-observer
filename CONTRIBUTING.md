# 开发规范

## 分支与合入

- 所有新功能和修复都在单独的分支上开发，不直接提交到 `main`。
  - 分支命名：新功能 `feat/<简短描述>`，修复 `fix/<简短描述>`，文档 `docs/<简短描述>`。
  - 每个分支从最新的 `main` 拉出，一个分支只做一件事。
- 合入前必须通过测试：
  - `pnpm install && pnpm build && pnpm typecheck && pnpm lint && pnpm test`
  - 删掉 `dist` 再跑一次 `pnpm test`（确认测试不依赖构建产物）
  - 改动涉及界面时再跑 `pnpm build && pnpm smoke:browser`
- 测试通过后推送分支、创建 PR，PR 描述写清改了什么、怎么验证的、对文档的改动。
- PR 经过检查（代码与文档对齐的检查、端到端验证）后再合入 `main`，合入后删除分支。
- 文档（`docs/`）和代码在同一个 PR 里一起改，合入后两者保持一致。
