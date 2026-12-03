# 思源发布站

思源笔记的分享与博客发布产品。设计与实现计划已确认，当前处于 M0 基础设施阶段。

## 设计资料

- [需求访谈](./requirements.md)：记录已确认的产品决定与待讨论边界。
- [领域术语表](./GLOSSARY.md)：统一产品领域用语。
- [同步事件调研](./sync-hook-research.md)：记录思源官方同步事件的源码核查及实测边界。
- [完整设计](./DESIGN.md)：架构、数据模型、发布流程、接口、失败场景与验收清单（已批准）。
- [实现计划](./PLAN.md)：M0—M5 里程碑、任务拆分、测试策略与交付顺序（已批准）。
- [隔离验证报告](./verification-report.md)：HTML 导出产物、Neo 主题、公式与中文检索的实测结论。

代码位于 `apps/server`（发布服务）和 `apps/plugin`（思源插件），共享协议在 `packages/shared`。

## 开发

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm dev:server
```

服务默认监听 `0.0.0.0:8080`，数据目录为 `./data`。健康检查：`GET /healthz`。

M0 已提供 workspace、共享发布协议、服务骨架、数据库迁移、插件包边界和容器配置。`linux/amd64` 和 `linux/arm64` 镜像均已通过构建和健康检查。GitHub Actions 首次运行待确认。
