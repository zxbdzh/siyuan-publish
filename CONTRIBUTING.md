# 参与思源发布站

[README.md](README.md) · [Pull Requests](https://github.com/zxbdzh/siyuan-publish/pulls)

从 `main` 建分支。插件在 `apps/plugin`，站点在 `apps/server`，共用协议在 `packages/shared`。涉及跨端行为先看[领域术语表](GLOSSARY.md)，部署改动核对[运维手册](docs/deployment.md)。

1. 用虚构笔记说明作者操作和读者看到的内容。注明站点、插件和思源各自版本。无须公开真实站点。
2. 按[开发说明](README.md#开发)安装依赖。代码改动运行 `pnpm typecheck`、`pnpm test` 和 `pnpm build`；在隔离环境验证访问边界、旧链接和任务重试。
3. PR 写清是否需要重建站点、更新插件或迁移数据，提供回退步骤。切勿附带真实文档、日志里的令牌或授权短码。
