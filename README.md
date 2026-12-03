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

如果 Windows 终端里的中文日志乱码，在同一个窗口先运行 `chcp 65001`，再启动服务。

### 配置作者登录

1. [创建 GitHub OAuth App](https://github.com/settings/applications/new)。Homepage URL 填站点根地址，Authorization callback URL 填 `https://你的站点域名/auth/github/callback`。在本机开发时，回调使用实际地址和端口，例如 `http://127.0.0.1:18088/auth/github/callback`。
2. 启动前设置 `SITE_URL`、`GITHUB_CLIENT_ID` 和 `GITHUB_CLIENT_SECRET`。`SITE_URL` 必须与浏览器访问的站点地址一致，生产环境使用 HTTPS。Docker Compose 会读取这两个 GitHub 环境变量。
3. 在 `/setup` 指定作者的 GitHub 用户名。初始化后，从首页点「使用 GitHub 登录」。首次成功登录会绑定 GitHub 账号，之后即使账号改名也能继续登录。

如果使用反向代理，请在 `/auth/github/callback` 的访问日志中省略查询参数，避免记录 GitHub 授权码。

M0 已提供 workspace、共享发布协议、服务骨架、数据库迁移、插件包边界和容器配置。`linux/amd64` 和 `linux/arm64` 镜像均已通过构建和健康检查。GitHub Actions 首次运行待确认。
