# 思源发布站

思源笔记的分享与博客发布产品。设计与实现计划已确认；已完成 M0、M1 与 M2 的博客根目录、文档树发布，正在实现阅读页样式（M2-3）。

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

### 导入思源样式资源

阅读页复用思源自身的基础样式与主题。首次部署或升级思源后执行一次：

```bash
pnpm --filter @siyuan-publish/server import-static --siyuan "D:/software/SiYuan" --data ./data
```

需要跟随市场安装的主题（如 Neo）时追加 `--theme`：

```bash
pnpm --filter @siyuan-publish/server import-static --siyuan "D:/software/SiYuan" \
  --theme neo="<思源工作区>/conf/appearance/themes/neo" --data ./data
```

资源按内容哈希写入 `<数据目录>/static/`，当前版本记录在 `static/manifest.json`，`/static/...` 直接对外提供。容器部署时对挂载的数据目录执行同一命令，或在容器内运行 `node dist/cli/import-static.js`（需把思源目录挂载进容器）。旧的哈希目录会保留，便于回滚。

阅读页默认使用 `daylight` / `midnight` 主题和 `github` / `base16/dracula` 代码高亮，可用 `THEME`、`DARK_THEME`、`CODE_THEME`、`CODE_DARK_THEME` 覆盖。公式在服务端预渲染，代码高亮与图表在浏览器执行，失败时保留源码。

### 配置作者登录

1. [创建 GitHub OAuth App](https://github.com/settings/applications/new)。Homepage URL 填站点根地址，Authorization callback URL 填 `https://你的站点域名/auth/github/callback`。在本机开发时，回调使用实际地址和端口，例如 `http://127.0.0.1:18088/auth/github/callback`。
2. 启动前设置 `SITE_URL`、`GITHUB_CLIENT_ID` 和 `GITHUB_CLIENT_SECRET`。`SITE_URL` 必须与浏览器访问的站点地址一致，生产环境使用 HTTPS。Docker Compose 会读取这两个 GitHub 环境变量。
3. 在 `/setup` 指定作者的 GitHub 用户名。初始化后，从首页点「使用 GitHub 登录」。首次成功登录会绑定 GitHub 账号，之后即使账号改名也能继续登录。

如果使用反向代理，请在 `/auth/github/callback` 的访问日志中省略查询参数，避免记录 GitHub 授权码。

M0—M2 已完成可运行切片：工作区与容器、单篇分享与设备授权、博客根目录、文档树发布与草稿继承，以及复用思源主题与渲染资源的阅读页。数据库块随文档导出为只读表格快照。博客首页与搜索订阅在后续里程碑实现。
