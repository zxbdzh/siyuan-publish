# 思源发布站

[![GitHub release](https://img.shields.io/github/v/release/zxbdzh/siyuan-publish?color=3465A4)](https://github.com/zxbdzh/siyuan-publish/releases/latest) [![MITNC-1.0](https://img.shields.io/badge/license-MITNC--1.0-3465A4)](LICENSE) [![GitHub stars](https://img.shields.io/github/stars/zxbdzh/siyuan-publish?color=3465A4)](https://github.com/zxbdzh/siyuan-publish/stargazers)

[部署站点](#部署) · [下载插件](https://github.com/zxbdzh/siyuan-publish/releases/latest) · [使用指南](./apps/plugin/README_zh_CN.md) · [常见问题](#常见问题)

从思源把一篇笔记发给指定读者、整理成多篇资料集，或发布到个人博客。

| 想把笔记给谁看？ | 从这里开始 |
| --- | --- |
| 发一篇给指定读者 | 打开「发布当前文档」，检查访问范围和读者预览 |
| 把多篇资料一起分享 | 逐篇核对入选文档，留意是否包含博客草稿 |
| 维护一个公开博客 | 在文档树右键发布博客目录，后续只更新新增和修改的文章 |

**版本搭配**　`0.3.2` 是插件修复版，站点仍用 `0.3.1`，无需重建。**若站点仍早于 0.3.1，先升级站点并检查原链接，再更新插件。** 详见[升级与回滚](./docs/deployment.md#7-升级与回滚)。

## 部署

生产部署使用 Docker Compose + HTTPS 反向代理，完整步骤见 [部署与运维手册](./docs/deployment.md)：

- 示例配置：`deploy/docker-compose.yml`、`deploy/nginx.conf.example`、`deploy/Caddyfile.example`。
- 环境变量全集见手册第 4 节，仓库根目录 `.env.example` 可作起点。
- 首次部署后需导入思源静态资源、用日志中的 Setup 令牌完成初始化。
- 备份、隔离恢复、升级与回滚步骤均在手册中。

## 插件

已有站点？从 [GitHub Releases](https://github.com/zxbdzh/siyuan-publish/releases/latest) 获取插件 `package.zip`。这是思源插件，不是站点镜像。每台设备需单独授权。

- 在笔记中打开「发布当前文档」，查看已有链接、访问范围和自动更新状态。新建分享可逐篇查看读者预览。分享范围可能包含博客草稿。
- 内部稿只给团队时，先暂停本篇自动更新，等站点确认后再保存。在「更新多处」只勾团队版并预览。漏选某处不会关闭那里的自动更新。
- 关窗或断网后在「发布中心 → 待处理」查询原任务。部分成功时只重新核对失败的去向。「已发布」可以按标题、备注或原地址查找。
- 桌面和手机均可手动发布、暂停本篇或查任务。只有桌面能负责后台自动发布。留言、访问统计和博客专题由作者在网页分别批准。
- 从文档树右键发布博客目录。首次确认完整清单，后续用「更新博客（仅新增和修改）」保留其他文章。博客专题可跨目录选文、排序，发布后可在普通分享文末推荐。

详见[插件使用说明](./apps/plugin/README_zh_CN.md)。

### 安装到思源

```bash
pnpm plugin:install -- --workspace "F:/SiYuan-note" --kernel http://127.0.0.1:6806 \
  --site https://publish.example.com
```

脚本会构建插件、复制到工作区 `data/plugins/siyuan-publish` 并通过内核 API 启用；`--site` 是首次打开时预填的发布站地址。需要思源已开启「集市 → 信任」，每台设备仍要在插件里获取短码并授权。加 `--no-build` 可跳过构建，直接复制现有 `dist`。

## 常见问题

<details>
<summary>更新插件需要重新部署站点吗？</summary>

站点已经是 0.3.1 时，只升级插件到 0.3.2，不用重建站点。更早版本请先按[升级与回滚](./docs/deployment.md#7-升级与回滚)核对原链接。

</details>

<details>
<summary>关窗或断网时，怎么知道发布成功了没有？</summary>

打开「发布中心 → 待处理」查原任务，再从「已发布」按原地址核对。只处理未成功的去向，不要重发整批。

</details>

<details>
<summary>为什么手机改了笔记，读者看到的还是旧版？</summary>

手机支持手动发布，后台自动发布由桌面端负责。检查本篇自动更新状态、目标站点和待处理任务。

</details>

## 反馈与贡献

[反馈问题](https://github.com/zxbdzh/siyuan-publish/issues/new?template=bug_report.yml) · [提出建议](https://github.com/zxbdzh/siyuan-publish/issues/new?template=feature_request.yml) · [贡献指南](CONTRIBUTING.md)

请用虚构笔记复现，注明是插件、分享页还是博客。不要贴发布密钥、授权短码、Setup 令牌或私密链接。

## 设计资料

- [需求访谈](./requirements.md)：记录已确认的产品决定与待讨论边界。
- [领域术语表](./GLOSSARY.md)：统一产品领域用语。
- [三端升级设计](./docs/superpowers/specs/2026-12-13-publish-upgrade-design.md)和[工程与验收说明](./docs/superpowers/specs/2026-12-13-publish-upgrade-acceptance.md)记录插件、Share 和 Blog 的目标体验与验收方法。
- [同步事件调研](./sync-hook-research.md)：记录思源官方同步事件的源码核查及实测边界。
- [完整设计](./DESIGN.md)：架构、数据模型、发布流程、接口、失败场景与验收清单（已批准）。
- [实现计划](./PLAN.md)：M0—M5 里程碑、任务拆分、测试策略与交付顺序（已批准）。
- [隔离验证报告](./verification-report.md)：HTML 导出产物、Neo 主题、公式与中文检索的实测结论。

代码位于 `apps/server`（发布服务）和 `apps/plugin`（思源插件），共享协议在 `packages/shared`。

[查看 0.3.3 更新说明](./docs/release-0.3.3.md)：在独立沙箱中显示文档里的 HTML 块与 iframe，正文和站点权限保持隔离。[0.3.2 更新说明](./docs/release-0.3.2.md)修复后台在分享状态未变时反复触发云同步；[0.3.1 更新说明](./docs/release-0.3.1.md)记录更新本篇的简化流程、顶栏自动更新提示和无效查询的去除。

## 开发

需要 Node.js 24.7.0 或更高版本和 [package.json](package.json) 指定的 pnpm。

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

导入命令默认附带 Neo 1.8.6 的「新粗野主义 / retroconsole」阅读样式快照，写入 `static/manifest.json` 的 `extraCss` 后由所有阅读页自动加载。快照只包含静态阅读需要的配色、噪点纹理、硬阴影与标题序号，不加载 Neo+ 插件脚本，也不复现依赖编辑器的交互效果。需要自定义快照时传 `--neo-brutalism <目录>`，目录内需有 `theme.css` 和可选 `noise.png`；不希望附带样式时可删去清单中的 `extraCss`。主题或预设升级后需重新提取快照。

阅读页默认使用 `daylight` / `midnight` 主题和 `github` / `base16/dracula` 代码高亮，可用 `THEME`、`DARK_THEME`、`CODE_THEME`、`CODE_DARK_THEME` 覆盖。公式在服务端预渲染，代码高亮与图表在浏览器执行，失败时保留源码。

### 配置博客首页

博客根目录在「管理后台 → 博客目录」添加（同一文档可作为多个根目录的入口）。完成初始化后，访问 `/` 即为博客首页，读者还可从 `/auth/github` 登录作者账号。首页和文章列表的可选项通过环境变量配置，见 `.env.example`：

| 变量 | 作用 |
| --- | --- |
| `SITE_NAME` | 站点标题，留空时使用「思源发布站」。 |
| `SITE_DESCRIPTION` | 首页站点介绍，纯文本，可留空。 |
| `BLOG_HOME_DOCUMENT_ID` | 指定一篇已公开文章作为首页正文；需填思源文档 ID（形如 `20261203120000-grand01`）。文章若停用或不可发现，首页自动省略正文。 |
| `BLOG_PUBLIC_TAGS` | 首页列表允许公开的标签，逗号分隔，精确匹配或 `笔记/*` 前缀；默认不显示标签。 |

文章的公开范围由已启用的博客根目录决定。首页只列出允许发现且有正文的文章。「最新发布」按首次公开时间列出最多 20 篇，「近期修订」按最后修订时间列出最多 8 篇。仅改变排列顺序、权限或重发相同内容不会产生修订。摘要优先采用作者填写的内容，其次取自动摘要或标题。没有专题时读者仍可从目录和最新文章进入。

配置修改后需重启服务生效。Docker Compose 部署时把变量写进 `deploy/docker-compose.yml` 的 `environment`，或同目录下的 `.env` 文件。

### 配置作者登录

1. [创建 GitHub OAuth App](https://github.com/settings/applications/new)。Homepage URL 填站点根地址，Authorization callback URL 填 `https://你的站点域名/auth/github/callback`。在本机开发时，回调使用实际地址和端口，例如 `http://127.0.0.1:18088/auth/github/callback`。
2. 启动前设置 `SITE_URL`、`GITHUB_CLIENT_ID` 和 `GITHUB_CLIENT_SECRET`。`SITE_URL` 必须与浏览器访问的站点地址一致，生产环境使用 HTTPS。Docker Compose 会读取这两个 GitHub 环境变量。
3. 在 `/setup` 指定作者的 GitHub 用户名。初始化后，从首页点「使用 GitHub 登录」。首次成功登录会绑定 GitHub 账号，之后即使账号改名也能继续登录。

如果使用反向代理，请在 `/auth/github/callback` 的访问日志中省略查询参数，避免记录 GitHub 授权码。

已完成的主要能力：单篇分享与设备授权、博客根目录、文档树发布与草稿继承、复用思源主题与渲染资源的阅读页、博客首页与目录导航、稳定地址与搜索、评论与邮件通知、聚合统计、加密备份与隔离恢复、发布历史与性能基准。部署、备份恢复与升级步骤见 [部署与运维手册](./docs/deployment.md)。

## 许可证

本仓库原创代码采用 [MITNC-1.0 许可证](./LICENSE)。第三方依赖保留各自的许可证，见 [第三方声明](./THIRD_PARTY_NOTICES.md)。

服务端的 Neo / Neo-Plus 阅读样式快照采用 GPL-3.0，完整许可与来源说明随素材保留；Git 历史及 `v0.0.1` 标签中的同一快照也遵循该许可，不受根 MITNC-1.0 许可证覆盖。插件安装包不包含这部分服务端素材。
