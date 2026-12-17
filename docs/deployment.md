# 部署与运维手册

适用于 `0.3.1`。站点以单实例运行，一个 Node.js 进程使用一份 SQLite 数据库和数据目录，前面放 HTTPS 反向代理。不支持多实例共用数据目录。从 `0.1.16` 升级请先看[第 7 节](#7-升级与回滚)；从 `0.2.x` 升级到 `0.3.1` 没有新增升级脚本。

仓库内的示例：`deploy/docker-compose.yml`、`deploy/nginx.conf.example`、`deploy/Caddyfile.example`。

## 1. 前置条件

| 项目 | 要求 |
| --- | --- |
| 主机 | Linux x86-64 或 ARM64，2 核 / 4 GB 起步；Docker 24+ 与 Compose v2 |
| 域名 | 已解析到服务器，能签发 HTTPS 证书 |
| GitHub OAuth App | Homepage 填站点根地址，Callback 填 `https://你的域名/auth/github/callback` |
| 数据目录 | 建议独立磁盘或云盘，至少预留备份与发布历史的 2—3 倍空间 |
| 思源安装目录 | 首次部署与升级思源后用来导入阅读页样式和渲染脚本 |

密钥准备（生成后离线保存，丢失无法找回）：

```bash
openssl rand -base64 32   # MASTER_KEY：加密评论邮箱等敏感配置
openssl rand -base64 32   # BACKUP_KEY：加密备份包，必须与 MASTER_KEY 分开
```

## 2. 首次部署

### 2.1 准备配置

```bash
git clone <仓库地址> siyuan-publish
cd siyuan-publish/deploy
cp ../.env.example .env
```

编辑 `deploy/.env`，至少填写：

```dotenv
NODE_ENV=production
SITE_URL=https://publish.example.com
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
MASTER_KEY=...
BACKUP_KEY=...
```

其余可选项见第 4 节。`deploy/.env` 已被 `.gitignore` 忽略，不要把真实密钥提交到仓库。

### 2.2 构建并启动

以下步骤用于首次安装。镜像内的 `node` 用户（UID 1000）必须能写入 `deploy/data`。请在 `deploy/` 下先建好目录，再启动容器。已有站点请按[第 7 节](#7-升级与回滚)升级。

```bash
mkdir -p data
sudo chown 1000:1000 data
docker compose build app
docker compose up -d --wait app
docker compose ps
curl -fsS http://127.0.0.1:8080/healthz
```

默认只监听宿主机的 `127.0.0.1:8080`，由本机反向代理提供 HTTPS。

### 2.3 导入思源静态资源

阅读页复用思源自带的主题、公式、代码高亮和 Mermaid 脚本。把本机思源安装目录挂进容器执行一次：

```bash
docker compose run --rm --no-deps \
  -v "/path/to/SiYuan:/siyuan:ro" \
  app node dist/cli/import-static.js --siyuan /siyuan --data /data
```

需要市场主题（如 Neo）时追加 `--theme`：

```bash
docker compose run --rm --no-deps \
  -v "/path/to/SiYuan:/siyuan:ro" \
  -v "/path/to/workspace/conf/appearance/themes/neo:/neo:ro" \
  app node dist/cli/import-static.js --siyuan /siyuan --theme neo=/neo --data /data
```

命令会打印新的 `static/manifest.json`。资源按内容哈希存放，旧版本目录保留，回滚镜像时仍可读取；重新导入后需重启应用。

### 2.4 初始化站点

首次启动时，进程日志会打印一次性 Setup 令牌（每次重启轮换）：

```bash
docker compose logs app | grep setupToken | tail -1
```

打开 `https://你的域名/setup`，填写作者 GitHub 登录名与 Setup 令牌。完成后入口关闭，其他路径不再重定向到初始化页。随后从首页「使用 GitHub 登录」完成首次绑定。

### 2.5 首次验收

```bash
curl -fsS https://你的域名/healthz          # status=ok, database=ok
curl -fsS https://你的域名/robots.txt
```

在思源中：插件设置里填站点地址 → 按提示完成设备授权 → 发布一篇合成文档 → 打开生成的链接；再从文档树右键「发布到博客（含子文档）」，确认首页、目录和文章可读。

启用 `SHARE_URL` 时，两个域名都指向同一实例（同一 Node.js 进程与数据目录），反向代理分别终结 HTTPS。从插件发布普通分享，确认链接使用分享域名；分享页「返回首页」回到博客域名；博客、GitHub 登录和设备授权仍在 `SITE_URL`。

## 3. 反向代理

应用只信任显式配置的代理来源。代理与容器同机时：

```dotenv
TRUST_PROXY_CIDRS=127.0.0.1/32,::1/128
```

启用 `SHARE_URL` 时，为两个域名各配一个 HTTPS 站点，都反代到同一个应用端口；不要为分享域名再启动第二个进程或第二份数据目录。两个域名的证书与转发头要求相同。

代理在另一个容器/网段时，填该网段的 CIDR（例如 Docker 默认桥接的 `172.16.0.0/12`，生产环境应收窄到实际网段）。**不要**在应用直接暴露公网时配置信任，否则客户端可伪造 `X-Forwarded-For` 绕过限流。

Nginx 与 Caddy 示例见 `deploy/nginx.conf.example`、`deploy/Caddyfile.example`。要点：

- 必须传递 `X-Forwarded-For` 与 `X-Forwarded-Proto`。
- 博客和分享域名均需隐藏查询串、来源地址和 `/p/` 下的完整路径。短码在路径里，去掉问号后的参数仍会留下分享入口。不要在访问日志中加入请求体、Cookie 或授权头。
- 上传上限不低于 256 MiB（一次博客批次），并放宽 `client_max_body_size` 与超时。

## 4. 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `NODE_ENV` | 是 | 生产环境固定 `production`；此时 `SITE_URL` 必须是 HTTPS |
| `HOST` / `PORT` | 否 | 默认 `0.0.0.0:8080`；容器内保持默认 |
| `DATA_DIR` | 否 | 默认 `/data`（镜像内） |
| `SITE_URL` | 是 | 博客、作者登录与管理入口的外部根地址，参与 OAuth 回调、博客链接与 CSRF 校验 |
| `SHARE_URL` | 否 | 普通分享的独立外部根地址；留空时沿用 `SITE_URL`。只影响分享链接和分享页返回入口，作者入口仍在 `SITE_URL` |
| `SITE_NAME` / `SITE_DESCRIPTION` | 否 | 站点标题与首页介绍 |
| `BLOG_HOME_DOCUMENT_ID` | 否 | 指定首页正文文章，须为已公开文档 |
| `BLOG_PUBLIC_TAGS` | 否 | 首页允许展示的标签，逗号分隔，支持 `笔记/*` |
| `THEME` / `DARK_THEME` | 否 | 亮/暗阅读主题，默认 `daylight` / `midnight` |
| `CODE_THEME` / `CODE_DARK_THEME` | 否 | 代码高亮主题，默认 `github` / `base16/dracula` |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | 是 | 部署者自建 OAuth App |
| `MASTER_KEY` | 是 | 至少 16 位；加密评论邮箱与 S3 凭据。变更后旧邮箱无法解密 |
| `BACKUP_KEY` | 建议 | 至少 16 位；缺失时备份接口 503，站点其他功能照常 |
| `BACKUP_RETENTION` | 否 | 保留备份份数，默认 7 |
| `BACKUP_MAX_BYTES` | 否 | 备份总上限，超出先删最早，至少保留一份 |
| `S3_*` | 否 | `S3_ENDPOINT`、`S3_BUCKET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`、`S3_REGION`、`S3_PREFIX`、`S3_FORCE_PATH_STYLE` |
| `SMTP_*` / `AUTHOR_EMAIL` | 否 | 评论邮件通知；不配置时评论照常，只是不发信 |
| `VISIT_RETENTION_DAYS` | 否 | 访问统计保留天数，默认 90 |
| `HISTORY_RETENTION` | 否 | 每个发布对象保留的版本数，默认 20 |
| `MIN_FREE_SPACE_MB` | 否 | 发布前要求的最低剩余空间，默认 256 |
| `TRUST_PROXY_CIDRS` | 否 | 受信任代理网段，逗号分隔；见第 3 节 |
| `RESTORE_MODE` | 否 | 仅隔离恢复实例临时设为 `true`；强制本机监听并关闭发布、设备授权与通知 |
| `LOG_LEVEL` | 否 | 默认 `info`；排查时临时改 `debug` |

启动时集中校验配置，缺项或格式错误会直接退出并在日志指出变量名。

## 5. 日常运维

### 5.1 健康检查与日志

- `GET /healthz`：数据库可用返回 200，恢复实例额外带 `restoreMode: true`；503 表示数据库异常。
- 日志为 pino JSON，容器内 `docker compose logs -f app`。请求日志自动跳过 `/p`、`/assets`、`/auth/github/callback`、`/unsubscribe`。
- 反向代理也要按第 3 节配置访问日志。升级站点不会更改已有的代理配置。

### 5.2 数据目录

```text
data/
├── db.sqlite (+ -wal, -shm)   # 主库；不要手工改动或只备份主文件
├── assets/<hh>/<hh>/<hash>    # 内容寻址的图片与附件
├── static/                    # 导入的思源主题与渲染脚本
├── uploads/                   # 发布任务的临时上传，完成后清理
└── backups/                   # 本地备份（清单 + 加密块）
```

### 5.3 容量与自动清理

- 访问统计按 `VISIT_RETENTION_DAYS` 按天清理。
- 发布历史超过 `HISTORY_RETENTION` 的旧版本会被清理，当前版本始终保留。
- 可用空间低于 `MIN_FREE_SPACE_MB` 时会阻止新发布并提示；需扩容或清理旧备份。
- 建议监控磁盘使用率与 `/healthz`，并定期确认备份成功。

### 5.4 定时备份

配置 `BACKUP_KEY` 后，进程每小时检查一次，距上次成功满 24 小时执行本地备份；S3 目标由手动触发（见 6.1）。备份失败只记录日志，站点继续运行。

## 6. 备份与恢复

### 6.1 创建与查看备份

在浏览器登录作者后台，从开发者工具复制 `__Host-siyuan-session` Cookie 值，然后：

```bash
# 本地备份
curl -fsS -X POST https://你的域名/api/backups \
  -H "Cookie: __Host-siyuan-session=<值>" -H "Origin: https://你的域名" \
  -H "content-type: application/json" -d '{"target":"local"}'

# S3 备份（需配置 S3_*）
curl -fsS -X POST https://你的域名/api/backups \
  -H "Cookie: __Host-siyuan-session=<值>" -H "Origin: https://你的域名" \
  -H "content-type: application/json" -d '{"target":"s3"}'

# 查看恢复点
curl -fsS "https://你的域名/api/backups?target=local" \
  -H "Cookie: __Host-siyuan-session=<值>"
```

接口会返回恢复点 ID。备份包按内容寻址分块并加密；相同内容跨备份只存一份。**没有 `BACKUP_KEY` 就无法解密备份**，请与 `MASTER_KEY` 分开保管并做异地副本。

### 6.2 恢复到隔离目录

准备一个空目录，例如 `/srv/siyuan-restore`。确保它与原站数据目录相互独立，容器用户（UID 1000）有读写权。恢复自检会用执行命令的站点版本打开并升级**副本**，请保留原始备份。

```bash
cd /srv/siyuan-publish/deploy
docker compose run --rm --no-deps \
  -v /srv/siyuan-restore:/restore \
  app node dist/cli/restore.js --snapshot <恢复点ID> --to /restore --target local
```

从 S3 恢复时用 `--target s3`。命令先恢复到新目录，检查初始化状态、首页、可读文章、搜索、留言、权限、插件发布关闭和恢复模式，再只读对比 `DATA_DIR` 中的原库和恢复库。

| 退出码 | 怎么处理 |
| --- | --- |
| 0 | 本轮抽查通过，继续下节的停写核对 |
| 1 | 恢复或自检失败。保留原站，排查后换空目录重试 |
| 2 | 已恢复到隔离目录，但存在差异或无法读取原库。保持隔离，按下节核实后再决定是否切换 |

差异报告仅显示各类数量。同一处改动可能影响多类，不能把数字相加当成用户数。它不会自动合并两个站点，也无法知道未挂载的原库后来发生了什么。

### 6.3 人工核对与切换

在服务器上启动隔离实例（`RESTORE_MODE=true` 强制只监听 127.0.0.1，容器需用 host 网络才能从宿主机访问）：

```bash
docker run --rm --network host \
  --mount type=bind,src=/srv/siyuan-restore,dst=/data \
  -e RESTORE_MODE=true -e DATA_DIR=/data -e PORT=8081 \
  -e SITE_URL=https://你的域名 \
  siyuan-publish:local node dist/index.js
```

从服务器本机打开 `http://127.0.0.1:8081/`，核对首页、文章与留言。`/healthz` 应返回 `restoreMode: true`，插件发布和发布预览应返回 404。不要把隔离端口接到反向代理。以上示例假定镜像标签为 `local`。

**先停止写入并保留原站数据副本**。记录停写时间、最后成功的任务和备份时间。对比期间如果又有写入，换空目录重新比对。逐项核实以下内容。

- 从原地址检查改密、撤销、到期和已焚毁的分享，核对撤下的文章、停用目录和留言审核。旧备份中仍可能有正文与附件。
- 核对设备、单独批准的管理权限、未领取授权、作者登录和各类自动更新暂停。旧版不认识新增限制时保留能执行限制的站点，关闭受影响的入口。
- 核对新增去向、发布版本、排除范围、专题和备份后的其他改动。差异报告只查部分字段，不能代替原链接核验。若不能证明原权限和最新内容得到保留，继续隔离。

记录核对结果，停止隔离实例。确认可以切换后再按下例操作。

```bash
docker compose down
mv data "data.bak-$(date +%F-%H%M)"
mv /srv/siyuan-restore data
docker compose up -d
curl -fsS https://你的域名/healthz
```

切换后从读者原地址复查权限。异常时先停写，留存切换后的新增内容，确认原目录仍符合当前授权再切回。

## 7. 升级与回滚

从 `0.1.16` 升级时，站点会依次应用 0021 至 0030。**先升级站点，核对原地址，再升级各设备的插件。** 分享与博客共用站点，一起升级。无需重发旧文。

1. 记下当前版本、自动发布设备、最近成功任务和停写时间。暂停写入，按第 6 节创建并验证备份，另存原镜像和配置。保管好两把密钥以及 `data/burn-session.key`。不要用正式焚毁链接试读。
2. 在已核实版本的源码目录下确认 `deploy/.env` 和 `deploy/data` 指向预期配置与原数据目录。解压到新目录时，Compose 默认会使用新目录下的 `data`，看到初始化页应先停止并检查挂载。
3. 下例使用仓库自带的 Compose 配置和 8080 端口。先为新镜像指定独立的 `IMAGE_TAG`，如 `0.3.1`，并确认实际镜像名和数据挂载。用预构建镜像的主机先载入对应架构的镜像，跳过构建。再在 `deploy/` 执行启动命令。站点会一起执行待应用的升级脚本。任一脚本失败，整批撤销，排除原因后可重试。

```bash
docker compose build app
docker compose up -d --wait app
docker compose ps
curl -fsS http://127.0.0.1:8080/healthz
```

4. 确认 `version` 是 `0.3.1`、`database` 是 `ok`。从原地址检查博客旧别名、分享子篇、章节和密码。旧的密码会话可能需要重新解锁。双域部署再检查分享页返回博客、站内查找和留言。按第 3 节复核两个域名的访问日志。
5. 先用旧插件确认设备与原开关。各设备更新插件后，在「发布中心 → 站点与设备」核实绑定、主题、剩余空间和最近备份。留言、统计、专题需分别授权。站点未升级时，新插件可用原有单处操作。遇到需要核对暂停状态的旧请求时，新站会要求更新插件。
6. 用合成文档试一次只更新团队版，再回读客户链接和博客。核对无误后恢复写入。

### 回滚时先确认数据版本

迁移成功后无法自动降级。请保留支持现有权限的站点，暂停有问题的操作。

- **新版本未改动数据结构**。确认旧程序能执行当前权限后，再换回上一镜像并运行 `docker compose up -d`。
- **新版本已执行迁移**。不要用旧程序打开新库或已被新版本自检升级的副本。按第 6 节单独核对差异。需要旧程序验证时，用原版本在另一空目录重新恢复升级前的原始备份。旧版本无法落实已有权限收紧、暂停或焚毁记录时，保持隔离。

升级思源版本后需重新执行 2.3 的静态资源导入，再重启应用。

## 8. 故障排查

| 现象 | 检查 |
| --- | --- |
| 启动即退出 | 日志中的配置错误；`SITE_URL` 是否 HTTPS、密钥是否满足长度 |
| `/` 一直跳到 `/setup` | 尚未完成初始化；或数据目录不对，检查 `DATA_DIR` 挂载 |
| 初始化提示令牌无效 | 令牌随进程重启轮换，重新从日志取最新 `setupToken` |
| GitHub 登录 400/403 | OAuth App 回调地址与 `SITE_URL` 不一致；`Origin` 头被代理改写 |
| 登录 503「请求过多」 | 同一来源挂起登录超过 8 个；等待 10 分钟。代理后未配 `TRUST_PROXY_CIDRS` 时所有请求会被当成同一来源 |
| 搜索 429 | 同一来源超过 30 次/分钟；代理后同样检查受信任代理配置 |
| 页面无样式 | 未执行 2.3，或导入后未重启；检查 `data/static/manifest.json` |
| 备份 503 | 未配置 `BACKUP_KEY`；S3 目标另需完整 `S3_*` |
| 恢复提示目录非空 | 换一个空目录；恢复不会覆盖已有文件 |
| 评论不发信 | 未配置 SMTP 或 `MASTER_KEY`；查看日志中的「评论通知发送失败」 |
| 中文日志乱码 | Windows 终端先执行 `chcp 65001`（生产容器不受影响） |

## 9. 安全清单

- [ ] 只通过 HTTPS 反向代理暴露；容器端口仅绑定 `127.0.0.1`。
- [ ] `MASTER_KEY`、`BACKUP_KEY`、OAuth Secret 只放在环境变量或密钥文件，不进仓库、不进镜像。
- [ ] 两个域名的反向代理访问日志都不记录分享短码、查询串或来源地址。
- [ ] 备份目录与密钥异地保存；定期做一次恢复演练。
- [ ] 不把 `deploy/data` 放进任何同步盘或公开仓库。
- [ ] 升级前先备份；升级后核对 `/healthz` 与首页。

## 10. 本机验收记录（2026-12-05）

- `docker build -f docker/Dockerfile -t siyuan-publish:m5-8 .` 构建成功；镜像内包含 `dist/cli/import-static.js`、`dist/cli/restore.js` 与 `assets/neo-brutalism`。
- 容器启动后 `/healthz` 返回 `status=ok`、`database=ok`；未初始化时 `/` 302 到 `/setup`，初始化页正常渲染。
- 用日志中的 Setup 令牌完成初始化，`/api/setup` 返回 303，随后 `/` 返回 200。
- ARM64（M6-2）：`docker buildx build --platform linux/arm64 -f docker/Dockerfile -t siyuan-publish:m6-arm64 --load .` 构建成功，镜像 `linux/arm64`、约 97 MiB；QEMU 下启动后 `/healthz` 返回 `database=ok`，初始化 303，完成页与首页均 200。
- 隔离恢复（M6-4）：50 篇合成文章生成备份（213 块、约 852 KiB）；`restore.js` 恢复到空卷后 8 项自检全部通过；`RESTORE_MODE=true` 实例返回 `restoreMode:true`，首页 200、`/api/stats` 401、`/api/publish/jobs` 404。Docker Desktop 的 host 网络不向 Windows 暴露容器回环端口，验证在容器内用 Node fetch 完成。
- HTTPS 反向代理（M6-1，本机自签）：Caddy 用内部 CA 终止 TLS 并反代，`TRUST_PROXY_CIDRS` 收敛到 compose 网段。经 `https://localhost:18443` 完成初始化（303）、首页 200、`/healthz` 正常；`/auth/github` 的 302 中 `redirect_uri` 为 `https://localhost:18443/auth/github/callback`，会话 Cookie 带 `__Host-` 前缀与 `Secure`；同一端口的明文 HTTP 被 Caddy 以 400 拒绝。自签证书只证明链路与 Secure 判定，公网证书链和 HSTS 仍需真实域名复核。
- S3 备份与恢复（M6-3）：用 RustFS（严格校验 SigV4）作为 S3 目标，配置了非空前缀。30 篇合成文章加 1 个附件备份后，快照写入并可列出；恢复到空目录得到 1 个附件且内容一致，8 项自检全部通过。过程中发现并修复 `list` 在配置前缀时把前缀拼进对象路径的问题（真实 S3 会当成对象请求返回 404），已补路径断言。
- SMTP 通知（M6-5）：Mailpit 作为 SMTP 服务，用应用自带客户端投递中文主题与正文，收件箱解码正确。未覆盖认证、STARTTLS 与真实投递到达率。
- 未验证项：真实域名与公网证书、S3 厂商差异（分片上传、区域、权限策略）、真实 SMTP 认证与到达率、真实手机端插件。
