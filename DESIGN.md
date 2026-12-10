# 思源发布站：完整设计文档

- 版本：v1 草案
- 日期：2026-12-03
- 状态：已批准（2026-12-03）；实现计划确认前不编写产品代码
- 需求依据：[requirements.md](./requirements.md) 的 D01—D135
- 验证依据：[verification-report.md](./verification-report.md)、[sync-hook-research.md](./sync-hook-research.md)

## 1. 目标与非目标

### 1.1 目标

1. 在思源插件里一键把单篇文档、文档树或整本笔记本发布为可长期访问的网页。
2. 尽量保留思源编辑器的原生块结构、主题外观和常用阅读交互。
3. 把指定思源根目录组织成博客：首页、导航、文章、标签、归档、搜索、订阅源。
4. 服务独立部署在 NAS 或服务器，思源关闭后仍可阅读；支持 x86-64 与 ARM64。
5. 单人使用：一个 GitHub 作者账号、多台经授权设备、无公开注册。
6. 发布失败不破坏线上版本；历史可恢复；整站可备份和灾备恢复。

### 1.2 非目标

- 多用户注册、多人协作、公开投稿。
- 子路径部署、自动申请 HTTPS 证书、容器自更新。
- PWA、离线阅读、原生 App。
- 任意插件自定义块的原生渲染；无法可靠渲染时按 D63 处理。
- 普通分享进入博客搜索或博客导航（D44、D76）。
- 1 万篇 / 100 GB 以上的容量承诺；这是首版验收目标，不是已保证的上限。

## 2. 关键约束与验证结论

| 约束 | 设计含义 |
| --- | --- |
| 单人个人工具 | 权限模型只需“作者 / 访客”，不做角色体系 |
| 独立服务保存发布副本 | 阅读不依赖思源在线；发布副本是唯一线上内容 |
| 原生显示 | 发布链路使用思源 `exportHTML`，保留块结构和主题 CSS |
| 导出产物是片段 | 页面外壳、CSS 引用、脚本、CSP 都由发布服务生成 |
| 单篇完整导出约 37.6 MB | 运行时、主题、字体全站共享一份，禁止按文章复制 |
| 公式和 Mermaid 是占位 | 公式服务端预渲染；Mermaid 本地脚本客户端渲染 |
| 数据库视图只导出 AV JSON | 发布时生成静态表格快照，不能原样静态发布 |
| FTS5 trigram 对 2 字中文失效 | 1—2 字查询走 `LIKE` 兜底，3 字及以上走 FTS5 |
| Neo 单 CSS 支持亮暗 | 根元素设置 `data-theme-mode`，不维护两套主题 |
| 部署者提供 HTTPS | 应用只监听内网 HTTP 端口，信任配置的反向代理头 |
| 同步事件无变更清单 | 发布端自行比对内容摘要，事件只作触发信号 |

## 3. 总体架构

```mermaid
flowchart LR
  subgraph SiYuan["思源桌面 / 手机"]
    P["思源插件"]
    K["思源内核 API"]
  end

  subgraph Edge["反向代理 / NAS 网关"]
    R["HTTPS 终止<br/>X-Forwarded-*"]
  end

  subgraph Service["发布服务（Node.js + TypeScript）"]
    W["阅读端 SSR"]
    A["管理端 / API"]
    J["发布任务与校验"]
    X["HTML 清洗与改写"]
    S["搜索索引"]
    C["评论 / 统计"]
    B["备份任务"]
  end

  DB[("SQLite<br/>WAL + FTS5")]
  FS[("内容寻址资源库<br/>/data/assets")]
  BK[("本地备份目录 / S3")]
  GH["GitHub OAuth"]
  SMTP["SMTP"]

  P -->|导出 HTML / 资源 / AV JSON| K
  P -->|发布清单| R --> A
  A --> J --> X --> DB
  X --> FS
  S --> DB
  C --> DB
  B --> BK
  A --> GH
  C --> SMTP
  W --> DB
  W --> FS
```

### 3.1 组件职责

| 组件 | 职责 | 不负责 |
| --- | --- | --- |
| 思源插件 | 选择范围、调用导出、生成清单、展示状态、发起重试 | 保存线上副本、渲染阅读页 |
| 发布服务 | 校验、清洗、改写、版本提交、权限、搜索、评论、备份 | 编辑笔记、代替思源同步 |
| SQLite | 元数据、正文 HTML、版本、评论、统计、FTS5 索引 | 大附件二进制 |
| 内容寻址资源库 | 图片、附件、字体、主题、运行时文件 | 业务状态 |
| 反向代理 | HTTPS、域名、转发头 | 业务鉴权 |

### 3.2 运行时与进程

- 单个 Node.js 进程承载 HTTP 服务、发布任务和定时任务；首版不引入独立消息队列。
- 任务表承担持久化队列：进程崩溃后未完成任务标记为 `interrupted`，启动时按策略重试或等待手动重试。
- 启动时只自动重排 `attempts < 3` 的中断任务，重放幂等；超过后保持 `interrupted`，由作者调用 `POST /api/publish/jobs/:id/retry` 手动重试。失败任务保留上传内容直到重试成功，清理留给 M4-7。
- 数据库使用 WAL；写事务串行化，读请求不阻塞。
- 定时任务：备份、统计清理、搜索索引校验、过期分享清理、失败任务重试。
- 不使用 Redis、Elasticsearch 等外部依赖，降低 NAS 部署成本。

## 4. 领域模型

### 4.1 核心实体

| 实体 | 含义 | 关键不变量 |
| --- | --- | --- |
| Site | 一个部署实例 | 只有一个作者账号；只有一个站点地址 |
| Author | 唯一 GitHub 作者 | 只能由初始化或本地恢复命令绑定 |
| Device | 经作者确认的发布设备 | 每台独立凭据、可单独撤销；自动发布设备至多一台 |
| Notebook | 思源笔记本 | 以思源 notebook ID 标识 |
| BlogRoot | 博客根目录 | 指向笔记本内路径；可重叠；可单独停用 |
| Document | 思源文档 | 以思源文档 ID 标识；同一文档只生成一个博客文章 |
| Publication | 发布对象 | 普通分享或博客文章；各自独立版本链 |
| Revision | 一次成功发布的不可变快照 | 提交后不修改；线上版本指向其中一条 |
| Asset | 内容寻址的二进制资源 | 以 SHA-256 标识；同内容只存一份 |
| Comment | 某发布对象下的留言 | 与入口绑定；审核状态独立 |
| BackupSnapshot | 整站备份恢复点 | 含清单与去重块；独立加密密钥 |
| PublishJob | 一次发布任务 | 携带设备版本和内容摘要，用于防覆盖 |

### 4.2 关系

```mermaid
erDiagram
  NOTEBOOK ||--o{ DOCUMENT : contains
  NOTEBOOK ||--o{ BLOG_ROOT : exposes
  DOCUMENT ||--o| PUBLICATION : publishes
  PUBLICATION ||--o{ REVISION : has
  REVISION ||--o{ REVISION_ASSET : references
  ASSET ||--o{ REVISION_ASSET : stored_as
  PUBLICATION ||--o{ COMMENT : receives
  DEVICE ||--o{ PUBLISH_JOB : creates
  PUBLICATION ||--o{ PUBLISH_JOB : targets
```

### 4.3 发布对象类型

- `share`：普通分享，支持单篇、文档树、整本笔记本；有随机短 ID、访问级别、有效期、自动更新开关。
- `post`：博客文章，由博客根目录覆盖的文档生成；有稳定地址、别名、发布时间、更新时间、发现/收录开关。
- 同一文档可以同时有一个博客文章和一个或多个普通分享；两者版本链、权限、评论分开。

## 5. 数据模型

### 5.1 SQLite 表

```sql
-- 站点与账号
CREATE TABLE site_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE author_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  github_id TEXT NOT NULL UNIQUE,
  login TEXT NOT NULL,
  avatar_url TEXT,
  created_at INTEGER NOT NULL
);

-- 设备与登录会话
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  auto_publish INTEGER NOT NULL DEFAULT 0,
  epoch INTEGER NOT NULL DEFAULT 0,
  authorized_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);
-- 同一时间只允许一台自动发布设备；部分唯一索引兜底
CREATE UNIQUE INDEX idx_devices_auto_publish ON devices(auto_publish) WHERE auto_publish = 1;

CREATE TABLE admin_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

-- 站点级发布纪元：设备接管时递增，旧 epoch 任务不能提交
CREATE TABLE publish_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch INTEGER NOT NULL DEFAULT 0,
  auto_device_id TEXT REFERENCES devices(id)
);

-- 博客根目录
CREATE TABLE blog_roots (
  id TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL,
  path TEXT NOT NULL,
  nav_name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (notebook_id, path)
);

-- 文档与发布对象
CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL,
  title TEXT NOT NULL,
  hpath TEXT NOT NULL,
  source_updated_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE TABLE publications (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('share', 'post')),
  document_id TEXT NOT NULL REFERENCES documents(id),
  current_revision_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_publications_document ON publications(document_id, kind);

CREATE TABLE shares (
  publication_id TEXT PRIMARY KEY REFERENCES publications(id),
  short_id TEXT NOT NULL UNIQUE,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'link', 'password')),
  password_hash TEXT,
  expires_at INTEGER,
  discoverable INTEGER NOT NULL DEFAULT 0,
  indexable INTEGER NOT NULL DEFAULT 0,
  auto_update INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE posts (
  publication_id TEXT PRIMARY KEY REFERENCES publications(id),
  alias TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('active', 'withdrawn', 'draft')),
  discoverable INTEGER NOT NULL DEFAULT 1,
  indexable INTEGER NOT NULL DEFAULT 1,
  auto_update_paused INTEGER NOT NULL DEFAULT 0,
  first_published_at INTEGER,
  updated_at INTEGER,
  withdrawn_at INTEGER
);

CREATE TABLE post_aliases (
  alias TEXT PRIMARY KEY,
  publication_id TEXT NOT NULL REFERENCES publications(id),
  is_current INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- 版本
CREATE TABLE revisions (
  id TEXT PRIMARY KEY,
  publication_id TEXT NOT NULL REFERENCES publications(id),
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  html TEXT NOT NULL,
  digest TEXT NOT NULL,
  summary TEXT,
  source_updated_at INTEGER,
  created_at INTEGER NOT NULL,
  created_by_device_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('active', 'superseded', 'withdrawn')),
  UNIQUE (publication_id, seq)
);
CREATE INDEX idx_revisions_publication ON revisions(publication_id, seq DESC);

CREATE TABLE revision_assets (
  revision_id TEXT NOT NULL REFERENCES revisions(id),
  asset_hash TEXT NOT NULL REFERENCES assets(hash),
  logical_path TEXT NOT NULL,
  PRIMARY KEY (revision_id, asset_hash, logical_path)
);

CREATE TABLE assets (
  hash TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 标签
CREATE TABLE tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE post_tags (
  publication_id TEXT NOT NULL REFERENCES publications(id),
  tag_id INTEGER NOT NULL REFERENCES tags(id),
  PRIMARY KEY (publication_id, tag_id)
);

-- 评论
CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  publication_id TEXT NOT NULL REFERENCES publications(id),
  parent_id TEXT REFERENCES comments(id),
  nickname TEXT NOT NULL,
  email_enc TEXT,
  email_hash TEXT,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'hidden', 'deleted')),
  ip_hash TEXT,
  user_agent_hash TEXT,
  created_at INTEGER NOT NULL,
  approved_at INTEGER
);
CREATE INDEX idx_comments_publication ON comments(publication_id, status, created_at);

-- 统计（只存聚合）
CREATE TABLE visits_daily (
  day TEXT NOT NULL,
  path TEXT NOT NULL,
  referrer_host TEXT NOT NULL DEFAULT '',
  device_class TEXT NOT NULL DEFAULT 'unknown',
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, path, referrer_host, device_class)
);

-- 任务
CREATE TABLE publish_jobs (
  id TEXT PRIMARY KEY,
  publication_id TEXT NOT NULL,
  device_id TEXT,
  device_epoch INTEGER NOT NULL,
  base_revision_id TEXT,
  source_updated_at INTEGER,
  digest TEXT,
  payload_path TEXT,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'failed', 'done', 'interrupted')),
  error_code TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 备份
CREATE TABLE backup_snapshots (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  manifest_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  encrypted INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK (state IN ('running', 'complete', 'failed')),
  error_message TEXT
);

-- 数据库视图快照
CREATE TABLE av_snapshots (
  revision_id TEXT NOT NULL REFERENCES revisions(id),
  av_id TEXT NOT NULL,
  view_type TEXT NOT NULL,
  columns_json TEXT NOT NULL,
  rows_json TEXT NOT NULL,
  PRIMARY KEY (revision_id, av_id)
);
```

### 5.2 全文索引

```sql
CREATE VIRTUAL TABLE post_fts USING fts5(
  publication_id UNINDEXED,
  revision_id UNINDEXED,
  title,
  body,
  tags,
  tokenize = 'trigram'
);
```

- 写入与 `revisions` 提交在同一事务。
- 3 个字符及以上查询用 `MATCH`；1—2 个字符用 `LIKE '%q%'` 扫描标题、摘要和纯文本正文。
- 查询结果再按发布对象权限过滤；索引里可以存在受限内容，但读取时绝不返回给无权访客。
- 重建命令：`node dist/cli.js reindex`；重建期间旧索引继续服务，完成后原子替换。

### 5.3 存储布局

```text
/data
├── db.sqlite
├── db.sqlite-wal
├── assets/
│   └── ab/cd/<sha256>            # 内容寻址，只写一次
├── uploads/                      # 发布任务临时目录，提交后清理
├── backups/
│   └── <snapshot-id>/
│       ├── manifest.json.age
│       └── blobs/...
├── static/                       # 运行时、主题、字体、脚本
│   ├── base/<version>/
│   ├── themes/<theme>/<version>/
│   └── vendor/<name>/<version>/
└── logs/
```

- 正文 HTML 存 SQLite；单篇 50 KB 量级，1 万篇约 500 MB，可接受。
- 资源按 SHA-256 去重；同一图片被多篇文章引用只存一份。
- 运行时和主题按版本存一份，升级后保留上一版以便回滚。

## 6. 发布协议

### 6.1 清单格式

插件每次发布生成一个清单，服务端不直接信任其中的路径和权限。

```json
{
  "protocol": 1,
  "jobId": "uuid",
  "deviceId": "device-uuid",
  "deviceEpoch": 7,
  "kind": "share",
  "target": {
    "documentId": "20261203124242-g2p4zkn",
    "notebookId": "20261203124231-rbp9qsz",
    "scope": "doc",
    "rootPath": "/"
  },
  "baseRevisionId": "rev-uuid-or-null",
  "sourceUpdatedAt": 1764746552000,
  "documents": [
    {
      "documentId": "20261203124242-g2p4zkn",
      "title": "合成验证文档",
      "hpath": "/合成验证文档",
      "html": "<div ...>...</div>",
      "digest": "sha256:...",
      "assets": [
        {"path": "assets/spike.png", "hash": "sha256:...", "size": 1024, "mime": "image/png"}
      ],
      "av": [
        {"avId": "...", "viewType": "table", "columns": [], "rows": []}
      ],
      "tags": ["spike"],
      "sourceUpdatedAt": 1764746552000
    }
  ]
}
```

- 大文件不进 JSON：HTML 和 AV JSON 放 `uploads/<jobId>/`，清单只带相对路径和摘要。
- 服务端校验 `documentId`、路径、大小、MIME 和摘要；拒绝路径穿越。
- 清单中的权限字段只作提示，最终访问级别以服务端数据库为准。

### 6.2 发布流水线

```mermaid
sequenceDiagram
  participant P as 思源插件
  participant API as 发布服务
  participant Q as 任务表
  participant X as 清洗/改写
  participant DB as SQLite
  participant FS as 资源库

  P->>API: 创建任务（清单摘要）
  API->>DB: 校验设备、epoch、基线版本
  API->>Q: 入队
  Q->>X: 取任务
  X->>FS: 写入新资源（内容寻址）
  X->>X: 清洗 HTML、改写链接、预渲染公式
  X->>DB: 事务提交版本 + 资源引用 + FTS
  DB-->>X: 提交成功
  X->>DB: 切换 current_revision_id
  X->>Q: 标记 done
  API-->>P: 状态/链接
```

### 6.3 原子性

- 资源先写内容寻址库；写入失败不产生版本。
- 单篇发布在**一个 SQLite 事务**内完成：插入 `revisions`、`revision_assets`、`av_snapshots`、更新 FTS、更新 `publications.current_revision_id`、写发布记录。
- 博客逐篇提交：每篇独立事务；某篇失败只保留该篇旧版，其他篇继续（D68）。
- 目录、导航、标签页在博客批次的最后一次性重算；单个文档失败不阻塞其他文档。
- 提交后旧版本仍保留，供历史恢复和回滚。

### 6.4 防覆盖与设备接管

- 站点级 `publish_state.epoch` 单调递增；每次自动发布设备接管时递增，并把新设备 ID 和当前 epoch 写入 `publish_state`。
- 自动任务在创建时记录 `device_epoch`；提交事务检查 `device_epoch = publish_state.epoch`，旧 epoch 任务拒绝提交并返回 `EPOCH_STALE`（D96、D100、D104、D108）。
- 手动发布在入队时由服务端盖上当前 `publish_epoch`，因此其他设备仍可手动操作；但仍受下面的基线冲突检查约束。
- 同一发布对象再有 `base_revision_id` 检查：若当前版本已不是基线，且当前版本的 `source_updated_at` 更新，则判定冲突，要求手动重试。
- 基线是任务级单值，只对清单目标文档生效；正文摘要与当前版本一致时先按 no-op 放行，基线版本不存在则按冲突处理。
- 手动发布携带当前 epoch，不受自动发布接管影响；但仍受基线冲突检查。
- 设备接管首次发布前，服务端返回差异清单（新增、修改、撤下），作者确认后才入队（D24）。插件在导出后、上传前用同一份清单请求预览；确认状态保存在插件本机，未确认不上传。

### 6.5 触发

| 触发 | 行为 |
| --- | --- |
| 手动立即发布 | 插件直接创建任务 |
| 同步成功事件 | 授权设备收到 `sync-end` 后，对已配置的自动更新对象检查摘要 |
| 编辑静默兜底 | 保存后约 30 秒无继续修改，检查摘要 |
| 启动补查 | 插件启动或恢复运行时，对比上次成功版本 |
| 定时校验 | 服务端每日低峰扫描一次自动更新对象，补漏 |

- 事件只是触发信号，不证明导出就绪；导出前检查文档和资源可读。
- 相同内容摘要不产生新版本。
- 同步失败不阻断本地静默兜底。

## 7. 渲染与资源

### 7.1 页面外壳

```html
<!doctype html>
<html lang="zh-CN" data-theme-mode="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>文章标题 · 站点名</title>
  <link rel="stylesheet" href="/static/base/1/base.css">
  <link rel="stylesheet" href="/static/themes/neo/1/theme.css">
  <link rel="stylesheet" href="/static/site/1/site.css">
  <link rel="stylesheet" href="/static/vendor/katex/0.16.22/katex.min.css">
</head>
<body>
  <div class="protyle">
    <div class="protyle-wysiwyg" id="article">
      <!-- 清洗后的思源 HTML -->
    </div>
  </div>
</body>
</html>
```

- 主题 CSS 只保留 `theme.css` 与它引用的字体、图片；不复制 README、预览图、`.git`。
- 默认主题与 Neo 都通过 `data-theme-mode` 切换；访客选择存 `localStorage`，首次跟随 `prefers-color-scheme`。
- 站点自有样式放在最后，覆盖阅读页布局；不修改思源块类名。

### 7.2 HTML 清洗

保留：

- 语义块：`div`、`p`、`h1`—`h6`、`ul`、`ol`、`li`、`blockquote`、`table`、`thead`、`tbody`、`tr`、`th`、`td`、`pre`、`code`、`hr`、`br`、`img`、`a`、`strong`、`em`、`s`、`u`、`sup`、`sub`、`mark`。
- 必要的 `data-*`：`data-node-id`、`data-type`、`data-subtype`、`data-content`、`data-task`、`data-language`、`data-ref-id`。
- `id` 仅保留标题锚点需要的值，并做前缀化，避免与站点样式冲突。

移除：

- `script`、`style`、`iframe`、`object`、`embed`、`form`、`input`（任务列表复选框改为 CSS 绘制）。
- 所有 `on*` 事件属性、`contenteditable`、`spellcheck`、`draggable`。
- `.protyle-attr`、`.protyle-action`、`.protyle-icons`、`.protyle-action__drag`、`.protyle-action__title`、`.protyle-action__table`。
- 编辑器专用图标 `<svg><use ...>`；代码复制、公式源码查看等由站点脚本重新提供。
- 外部样式和未知协议链接。

### 7.3 链接改写

| 原内容 | 发布后 |
| --- | --- |
| `siyuan://blocks/<id>` | 目标是已发布且访客可访问的博客文章：`/blog/<alias>`。其他情况保留文字并显示为 `<span class="ref-unavailable">`（D79），因此 M1 普通分享中的思源文档链接均不可点击 |
| 块引用 `data-type="block-ref"` | 保留文字与 `data-ref-id`；目标已发布时悬浮预览，否则不可点击 |
| 图片/附件 `assets/...` | 匹配当前文档已入库的资源并改为 `/assets/<sha256>/<filename>`，文件名按 URL 编码。缺失或无效的地址移除，保留图片替代文字和附件链接文字。资源响应带权限检查 |
| 标签 `data-type="tag"` | 允许公开：`/tags/<name>`。其余标签从正文隐藏（D40），M1 默认隐藏全部标签 |
| 普通外链 | `target="_blank" rel="noopener noreferrer"`；协议只允许 `http`、`https`、`mailto` |
| 外部嵌入 | 替换为占位卡片，点击后加载沙箱 iframe |

- 标题锚点：`h1`—`h4` 生成稳定 slug；重复标题追加序号；地址栏可复制。
- 未发布来源不自动发布全文；只保留当前文档已可见的引用文字和嵌入片段（D11）。

### 7.4 公式

- 服务端用 KaTeX 预渲染所有 `data-subtype="math"` 节点。
- 行内公式替换 `span` 内部；公式块替换 `div` 内部。
- 保留 `data-math-source` 原文，渲染失败时显示源码并提示。
- KaTeX CSS 和字体作为共享资源，只加载一次。

### 7.5 Mermaid

- 发布页保留 `<pre class="mermaid" data-source="...">`，默认显示源码。
- 页面包含 Mermaid 时，按需加载本地 `mermaid.min.js`（共享资源，不连 CDN）。
- 初始化时读取当前 `data-theme-mode`，亮暗切换时重新渲染。
- 渲染失败保留源码和错误提示，不阻塞正文。
- 不在服务端引入无头浏览器；若后续需要 SEO 可读的图形，再评估预渲染。

### 7.6 数据库视图

采用**静态表格快照**：

1. 插件导出 `avId`、视图类型、列定义和已发布行。
2. 服务端生成 `<table>`，单元格按类型格式化（文本、数字、日期、选项、链接、资源）。
3. 看板、画廊、日历等视图统一退化为表格；在发布预览中明确提示。
4. 访客筛选、排序、分页只作用于快照数据；快照 JSON 放在 `<template>` 中，由站点脚本读取。
5. 数据库结构变化（新行、新字段、新来源）按 D27 暂缓整篇并提示确认。

### 7.7 共享资源

```text
/static/base/<version>/base.css
/static/themes/<theme>/<version>/theme.css
/static/themes/<theme>/<version>/fonts/...
/static/vendor/katex/<version>/katex.min.css
/static/vendor/katex/<version>/fonts/...
/static/vendor/mermaid/<version>/mermaid.min.js
/static/site/<version>/site.css
/static/site/<version>/site.js
```

- 资源 URL 带内容版本，可长期缓存 `immutable`。
- 升级时先写新版本目录，再切换配置；旧版本保留至少一个发布周期。
- 禁止把整个导出目录挂到公网。

## 8. 阅读端

### 8.1 路由

| 路径 | 内容 |
| --- | --- |
| `/` | 博客首页：站点介绍、最近更新、根目录入口 |
| `/blog/<alias>` | 博客文章；旧别名 301 到当前地址 |
| `/p/<shortId>` | 普通分享阅读页 |
| `/tags`、`/tags/<name>` | 标签索引、单标签列表 |
| `/archive`、`/archive/<year>` | 年份归档 |
| `/search?q=` | 博客搜索 |
| `/feed.xml`、`/atom.xml`、`/sitemap.xml`、`/robots.txt` | 订阅与收录 |
| `/assets/<hash>/<filename>` | 受权限保护的资源 |
| `/admin` | 管理端 |
| `/setup` | 一次性初始化 |

### 8.2 文章页

- 宽屏侧边目录；窄屏正文上方可展开目录（D53）。
- 标题滚动高亮；地址栏更新锚点。
- 前后篇按思源文档树顺序（D58）。
- 图片灯箱：同文档图片左右浏览、缩放、Esc 关闭。
- 代码块复制；复制失败提示。
- 块引用悬浮预览；只预览已发布且有权访问的目标。
- 反向链接与相关文章只取自同一博客的公开文章（D81）。
- 外部媒体先占位，点击后加载（D64）。
- 首版不做 PWA；移动网页正常阅读和切换主题（D120）。

### 8.3 首页与列表

- 最近更新按发布时间排序；展示标题、摘要、更新时间、允许公开的标签（D51、D130）。
- 摘要优先作者覆盖值，否则取正文首段；首段为空时取首个非空段落，仍为空则用标题（D124）。
- 根目录导航按配置名称和顺序展示；重叠根可有多个入口，文章地址唯一（D31、D77）。

### 8.4 主题

- 浅色/深色切换，默认跟随系统；选择存浏览器（D52、D57）。
- 首版验收默认主题与 Neo 的亮暗色（D127）。
- 不承诺其他思源主题样式兼容。

### 8.5 HTTP API

统一响应：

```json
{"code": 0, "message": "", "data": {}, "requestId": "req-uuid"}
```

错误码使用稳定字符串，例如 `AUTH_REQUIRED`、`DEVICE_REVOKED`、`EPOCH_STALE`、`BASE_CONFLICT`、`SPACE_INSUFFICIENT`、`EXPORT_FAILED`。管理接口使用登录会话；插件接口使用 `Authorization: Bearer <device-token>`；阅读接口匿名。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/device/start` | 插件发起设备授权，返回短码、领取凭据、确认地址和过期时间 |
| POST | `/api/auth/device/preview` | 作者登录后按短码核对设备名称和平台 |
| POST | `/api/auth/device/approve` | 作者登录后按短码确认设备 |
| POST | `/api/auth/device/token` | 原插件凭领取凭据换取设备令牌，只返回一次 |
| GET | `/api/device/me` | 插件校验设备令牌，读取本机授权状态 |
| GET | `/api/device/posts/:documentId` | 插件读取文章的自动更新与暂停状态 |
| POST | `/api/device/posts/:documentId/resume` | 插件手动恢复自动更新 |
| GET | `/api/devices` | 作者查看设备与撤销状态 |
| POST | `/api/devices/:id/auto-publish` | 作者指定自动发布设备，换设备时递增发布版本 |
| POST | `/api/devices/:id/revoke` | 作者撤销指定设备 |
| GET | `/api/status` | 服务版本、容量、最近备份、未完成任务 |
| POST | `/api/publish/jobs` | 创建发布任务，支持 `Idempotency-Key` |
| POST | `/api/publish/preview` | 插件接管后首次发布前获取新增、修改、撤下差异 |
| GET | `/api/publish/jobs/:id` | 查询任务状态、失败原因、发布结果 |
| POST | `/api/publish/jobs/:id/retry` | 重试失败任务 |
| GET | `/api/shares`、`PATCH /api/shares/:id` | 分享列表、权限、有效期、撤销 |
| GET | `/api/posts`、`PATCH /api/posts/:id` | 博客文章列表、发现/收录、撤下 |
| GET | `/api/history/:publicationId` | 发布历史 |
| POST | `/api/history/:revisionId/restore` | 恢复历史版本 |
| GET | `/api/comments?publicationId=` | 评论列表；访客只看到已通过，作者看到待审核、已通过和已隐藏 |
| PATCH | `/api/comments/:id` | 评论审核、隐藏、删除 |
| POST | `/api/comments/:id/reply` | 作者回复，直接通过审核 |
| PATCH | `/api/comments/settings` | 按页面开启或关闭评论 |
| POST | `/api/comments` | 访客提交评论 |
| POST | `/api/backups`、`GET /api/backups` | 手动备份、备份列表 |
| GET | `/api/search?q=&page=` | 博客搜索 |
| GET | `/api/stats?days=` | 访问统计汇总，仅作者 |
| POST | `/api/visits` | 聚合访问上报 |
| POST | `/api/setup` | 一次性初始化 |
| GET | `/healthz` | 健康检查 |

分页统一 `page`、`pageSize`（最大 100），返回 `total`。管理端 JSON 写接口校验 `Origin` 或 CSRF 令牌。插件使用设备 Bearer 令牌；发布任务创建接口用 `multipart/form-data` 在一次请求内提交 JSON 清单及文件，校验通过并入队后返回 `202`，由插件轮询状态。首批单篇分享的字段、限额与幂等规则见 [M1-4 发布任务接收](docs/superpowers/specs/2026-12-03-m1-4-publish-intake-design.md)。

## 9. 访问控制

### 9.1 普通分享

| 访问级别 | 规则 |
| --- | --- |
| `public` | 任何人可读；可单独开启站内发现和搜索引擎收录 |
| `link` | 持有随机短 ID 链接可读；不进入发现和搜索 |
| `password` | 输入密码后，当前浏览器会话可读；关闭浏览器后重新输入 |
| 过期 | 到达 `expires_at` 后按撤销处理 |
| 撤销 | 立即失效；页面返回通用不可用，不泄露标题和摘要 |
| 焚毁 | 开启后首次确认的读者浏览器在 12 小时内可读；其他浏览器立即失效；窗口结束清理内容（D141） |

- 焚毁分享在确认前只返回说明页，不消耗机会；首次确认由原子更新占用，只有赢得占用的浏览器获得会话 cookie，重复提交不重新签发。
- 焚毁会话与密码会话使用不同密钥：焚毁会话密钥持久保存在数据目录并随加密备份迁移，服务重启后窗口内会话仍有效；密码会话密钥保持每进程随机，不跨重启延长。
- 12 小时窗口结束后清除该分享全部历史正文、纯文本、摘要、快照、目录正文与搜索索引，保留标题、焚毁时间与状态；作者历史预览和恢复拒绝已焚毁分享。
- 源笔记、其他分享及仍被其他版本引用的附件不删除；既有整站备份不自动清理，可能保留副本，界面不得宣称永久擦除。

- 密码使用 Argon2id 哈希；比较恒定时间。
- 会话 Cookie 为 `HttpOnly`、`Secure`、`SameSite=Lax`；修改密码或撤销后服务端校验失败。
- 受保护页面 `Cache-Control: private, no-store`；公开页面可缓存但需能快速失效。

### 9.2 博客文章

- 博客文章默认公开；发现和收录可单独关闭（D30）。
- 博客文章的公开状态与同源普通分享独立（D9、D76）。
- 移出根目录、删除或草稿后，下一次成功发布撤下文章、列表和搜索入口（D13）。
- 撤下后稳定地址和旧别名返回 410 通用不可用页；重新发布后恢复（D32）。

### 9.3 附件

- 资源 URL 不直接暴露磁盘路径；请求时解析所属发布对象的权限。
- 多个分享共用同一附件时，任一有效授权即可下载；全部失效则拒绝。
- 已焚毁分享的附件与正文共用同一焚毁会话：只有窗口内的原确认浏览器可继续取附件；清理后附件引用删除，物理文件仅在全站无其他引用时删除。
- 已下载到访客设备的副本无法回收，页面明确提示（D29）。
- 受保护资源不使用公共 CDN 缓存。

### 9.4 搜索引擎

- 只有公开且允许收录的内容出现在 `sitemap.xml`。
- 受限内容返回 `X-Robots-Tag: noindex`。
- `robots.txt` 禁止抓取 `/admin`、`/api`、`/assets` 下的受保护资源。
- 撤下或权限变更后，页面状态码和 sitemap 在下一次发布时更新。

## 10. 搜索

- 索引字段：标题、正文纯文本、标签、摘要。
- 3 字及以上：FTS5 trigram；按相关度和发布时间排序。
- 1—2 字：`LIKE` 扫描标题、摘要和正文纯文本；1 万篇规模可接受。
- 结果只包含当前访客有权访问的公开博客文章；普通分享不进入博客搜索（D44）。
- 搜索结果展示标题、摘要、命中片段和更新时间；摘要做 HTML 转义。
- 索引与版本提交同事务；失败则整个发布回滚。
- 提供重建命令和索引一致性检查。

## 11. 评论与统计

### 11.1 评论

- 默认关闭，按页面开启（D41）。
- 博客文章和每个普通分享分别保存评论（D65）。
- 访客填写昵称和留言；邮箱可选，用于审核通过或作者回复通知（D43、D111）。
- 新评论默认 `pending`；作者在插件内看到待审核提醒，可选 SMTP 邮件（D126）。
- 作者可回复、隐藏、删除；支持频率限制和蜜罐字段。
- 通知邮件包含退订链接；退订只影响该邮箱的通知，不删除评论。
- 评论不随发布历史回退（D70）；整站灾备恢复按备份状态恢复（D97）。

### 11.2 统计

- 只保存按天聚合的访问量、路径、来源域和设备类别（D42）。
- 默认保留 90 天，作者可调整（D112）。
- 已登录作者和已授权发布设备的请求不计入（D128）。
- 不保存完整 IP、精确 User-Agent 或跨站标识；IP 只做加盐哈希用于去重，不落原始值。
- 不加载第三方统计脚本。
- 按 UTC 日期聚合；同一访客同一天同一路径只记一次（单实例内存去重）。
- 机器人 User-Agent、预取请求、作者会话和已授权设备都不计入（D128）。
- 清理在启动和跨天时执行，默认保留 90 天，`VISIT_RETENTION_DAYS` 可调（D112）。

## 12. 插件与管理端

### 12.1 思源插件

桌面端：

- 发布当前文档、包含子文档的文档树、整本笔记本。
- 选择普通分享或加入博客；设置访问级别、有效期、自动更新。
- 查看发布状态、失败原因、待发布变更、重试。
- 查看发布历史、预览、恢复。
- 管理评论、站点配置、根目录、导航、标签范围。
- 指定自动发布设备、接管差异确认。
- 查看服务状态、容量、最近备份。

手机端：

- 手动分享、撤销、修改权限。
- 查看状态和失败提示。
- 不提供复杂站点配置和自动发布设备指定（D17、D119）。

### 12.2 设备授权

1. 插件填写站点地址，请求设备码。
2. 服务端返回十分钟有效的短码、确认地址，以及只由插件保存的领取凭据。
3. 作者在网页登录 GitHub，输入短码，核对设备名称和平台后确认。
4. 原插件用领取凭据换取设备令牌。令牌只返回一次，由插件保存。
5. 每台设备可单独撤销；撤销后令牌立即失效。
6. 新增设备不自动成为自动发布设备，需单独指定（D48）。

### 12.3 管理端

只提供必要页面：

- 登录与设备确认。
- 站点设置、博客根目录、导航。
- 分享/文章列表、权限、历史、撤下。
- 评论审核。
- 备份与恢复。
- 运行状态与日志摘要。

管理端不承担日常编辑；编辑仍在思源完成。

## 13. 备份与恢复

### 13.1 备份内容

- SQLite 数据库（含正文、版本、评论、统计、设置）。
- 内容寻址资源库中所有被引用的块。
- 主题、运行时和站点静态资源版本清单。
- 备份清单：块哈希、大小、引用关系、数据库快照 ID。

### 13.2 方式

- 默认每日一次，保留最近 7 份；支持手动备份（D90）。
- 内容寻址增量去重：相同块只存一次，每个恢复点有完整清单（D129）。
- 备份包使用独立密钥加密（AES-256-GCM）；S3 服务端加密只作额外一层（D125）。
- 支持本地目录和 S3 兼容对象存储（D86、D99）。
- 空间上限优先于份数；清理最早备份，保留当前在线版本和正在进行的备份（D85）。
- 备份失败保留上次成功备份并告警，站点继续运行（D93）。
- 手动备份走 `POST /api/backups`（仅作者、校验来源）；未配置 `BACKUP_KEY` 时返回 503，站点其他功能不受影响。
- 每个恢复点保存一份加密清单，列出数据库块和资源块；恢复时逐块校验 sha256 后才写入目标目录，损坏的块直接拒绝。

### 13.3 恢复

1. 在服务器终端执行 `node dist/cli/restore.js --snapshot <备份 ID> --to <新数据目录> [--target local|s3]`；只写空目录，拒绝在线数据目录及其子目录。
2. 恢复后自动自检首页、文章、搜索、评论、权限和插件发布开关；任一项失败返回非零，不进入切换。
3. 用 `RESTORE_MODE=true` 启动临时实例；该模式强制监听 `127.0.0.1`，关闭设备授权、插件发布、定时备份和邮件通知（D103、D107）。
4. 临时实例只允许内网访问，不接公网，不接受插件发布。
5. 检查首页、文章、搜索、评论、权限；确认后由部署者切换正式入口，评论和访问权限恢复为备份时状态（D97）。
6. 检查完成后删除临时实例和临时数据目录。

### 13.4 发布历史

- 默认保留最近 20 次成功发布，可调整（D33）。
- 每次任务结束后按 `HISTORY_RETENTION` 清理旧版本；清理先删附件、表格快照和任务结果引用，当前在线版本始终保留。
- 支持单篇和整篇博客恢复；恢复正文和附件，沿用当前权限，不回退评论（D35、D39、D70）。
- 恢复后暂停自动更新，作者检查源笔记后手动开启（D34）。
- 空间不足时优先清理最早历史，当前在线版本始终保留（D66、D91）。
- 受理与执行前检查 `MIN_FREE_SPACE_MB`（默认 256 MB）；不足先清理历史，仍不足返回 507 `SPACE_INSUFFICIENT`。失败任务的上传内容保留 7 天后在启动时清理。

## 14. 失败场景

| 场景 | 行为 |
| --- | --- |
| 思源导出失败 | 保留线上版本；任务失败；插件显示原因和重试 |
| 资源缺失/读取失败 | 不提交该篇；区分暂时不可读与真实删除；其他篇继续 |
| 同步事件未到达 | 30 秒静默兜底 + 启动补查 + 每日校验 |
| 设备接管时旧任务在途 | 旧 epoch 提交被拒；已提交版本保留 |
| 基线冲突 | 拒绝旧内容覆盖；提示手动重试 |
| 磁盘空间不足 | 先清理可清理历史；仍不足则阻止发布并提示扩容 |
| SQLite 忙/锁超时 | 有限重试；失败保留旧版；记录任务错误 |
| 备份失败 | 保留上次成功备份并告警；站点继续 |
| S3 不可用 | 本地备份继续；S3 恢复点标记失败 |
| GitHub OAuth 不可用 | 已有管理会话继续；新登录提示稍后重试 |
| SMTP 未配置/发送失败 | 评论提交、审核、回复不受影响 |
| Mermaid 渲染失败 | 显示源码和错误提示，不阻塞正文 |
| 数据库快照无法渲染 | 阻止该篇发布或按 D63 经确认使用静态替代 |
| 主题资源缺失 | 回退默认主题并告警；不使用半套样式 |
| 反向代理头错误 | 拒绝启动或明确提示配置错误，不静默使用错误地址 |

## 15. 部署与配置

### 15.1 Docker

- 多阶段构建，运行镜像只含 Node.js、生产依赖和静态资源。
- 同时构建 `linux/amd64` 与 `linux/arm64`。
- 数据目录挂载 `/data`；容器只监听内网端口。
- 健康检查：`GET /healthz` 检查数据库和静态资源。
- 升级前检查备份和数据库版本；不自动替换运行版本（D61）。
- 提供 `docker-compose.yml` 示例和反向代理配置示例。

### 15.2 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `SITE_URL` | 是 | 外部 HTTPS 根地址 |
| `PORT` | 否 | 内网监听端口，默认 8080 |
| `DATA_DIR` | 否 | 数据目录，默认 `/data` |
| `GITHUB_CLIENT_ID` | 是 | 部署者自建 OAuth App |
| `GITHUB_CLIENT_SECRET` | 是 | OAuth App 密钥 |
| `MASTER_KEY` | 是 | 加密 S3 凭据、评论邮箱等敏感配置 |
| `BACKUP_KEY` | 是 | 备份包独立加密密钥 |
| `BACKUP_RETENTION` | 否 | 保留的备份份数，默认 7 |
| `BACKUP_MAX_BYTES` | 否 | 备份总字节上限，超出先清理最早备份；至少保留最近一份 |
| `RESTORE_MODE` | 否 | 临时恢复实例：强制本机监听，关闭插件发布、设备授权和通知 |
| `TRUST_PROXY_CIDRS` | 否 | 信任的代理网段 |
| `SMTP_*` | 否 | 评论通知（`SMTP_HOST`、`SMTP_PORT`、`SMTP_SECURE`、`SMTP_USER`、`SMTP_PASS`、`SMTP_FROM`） |
| `AUTHOR_EMAIL` | 否 | 待审核评论提醒的收件地址；缺失时只发留言人通知 |
| `S3_*` | 否 | 备份目标 |

- 主密钥通过环境变量或密钥文件注入；启动时检查存在且能解密现有配置，失败则阻止 S3 并明确报错（D105）。
- 主密钥和备份密钥分离；备份密钥丢失无法恢复备份。

### 15.3 初始化

- 未初始化时只开放 `/setup` 和静态资源；其他路径重定向到初始化。
- 初始化令牌打印在容器日志，防止未授权初始化。
- 填写站点地址、GitHub OAuth、作者账号、首个博客根目录。
- 完成后关闭初始化入口（D121）。

### 15.4 本地恢复

- 提供 `node dist/cli.js recover-author`，只能在服务器终端执行。
- 校验数据目录权限和确认短语；重新绑定 GitHub 账号。
- 恢复后旧管理会话和设备令牌全部失效（D62）。

## 16. 安全与隐私

- 所有管理接口要求登录会话；设备接口要求设备令牌；两者分离。
- CSRF：管理端和评论提交使用 SameSite Cookie + 双提交令牌。
- XSS：服务端清洗 + CSP；禁止内联脚本，脚本带 nonce。
- SQL 注入：全部参数化查询；动态排序字段白名单。
- 路径穿越：资源路径只接受内容哈希和文件名，不接受 `..`。
- 限流：登录、密码尝试、评论、搜索、设备码接口分别限流。
- 日志脱敏：不记录密码、令牌、Cookie、完整邮箱。
- 备份加密密钥不写入数据库和日志。
- 外链 `noopener noreferrer`；外部嵌入使用沙箱。
- 隐私：统计只存聚合；评论邮箱加密保存；提供退订。

## 17. 性能与容量

| 指标 | 目标 | 测量方式 |
| --- | --- | --- |
| 冷启动可浏览 | 2 核 / 4 GB，1 万篇元数据，60 秒内 | 容器重启后不预热，首页、列表、文章、搜索均可用（D92、D95、D98） |
| 普通文章打开 | 2 秒内 | 单用户、合成数据、重复测量 |
| 博客搜索 | 2 秒内 | 同上 |
| 附件下载 | 不设固定时限 | 取决于网络和文件大小 |

实现手段：

- SQLite 索引覆盖列表、标签、归档、搜索。
- 首页最近文章用部分索引直接取 20 篇；搜索只按命中 ID 回查文章，不加载全量元数据（M5-6 实测）。
- 正文 HTML 与元数据分表；列表不加载正文。
- 资源流式响应，支持 Range 和 ETag。
- 共享静态资源长缓存；公开页面短缓存并可失效。
- 发布任务分批处理，避免一次性占用过多内存。

## 18. 验收清单

### 18.1 发布

- [ ] 单篇、文档树、整本笔记本均可发布。
- [ ] 普通分享支持公开、仅链接、密码、有效期、撤销。
- [ ] 博客默认自动更新；固定版本需确认后替换。
- [ ] 发布失败保留线上版本，插件显示原因和重试。
- [ ] 相同内容不产生重复版本。
- [ ] 设备接管时旧任务不能覆盖新版本。
- [ ] 首次发布失败不返回可用链接。

### 18.2 原生显示

- [ ] 文本、标题、列表、引用、表格、图片、附件、代码块正常显示。
- [ ] 行内公式和公式块由 KaTeX 渲染；失败保留源码。
- [ ] Mermaid 渲染为图形，可查看源码；失败不阻塞正文。
- [ ] 数据库视图生成静态表格快照，筛选、排序、分页只作用于快照。
- [ ] 块引用悬浮预览、反向链接、相关文章只指向有权访问的已发布内容。
- [ ] 图片灯箱、代码复制、目录锚点、前后篇导航可用。
- [ ] 默认主题与 Neo 的亮暗色通过验收。

### 18.3 博客与阅读

- [ ] 首页、根目录导航、最近更新、标签、归档正常。
- [ ] 文章地址稳定；改标题/移动目录后旧地址跳转。
- [ ] 撤下后返回通用不可用页，不泄露标题和摘要。
- [ ] 搜索只包含公开博客文章；中文 2 字和 3 字以上均可检索。
- [ ] RSS/Atom、sitemap、robots 只包含允许收录的公开内容。
- [ ] 移动端可正常阅读和切换主题。

### 18.4 权限与安全

- [ ] 密码分享关闭浏览器后需重新输入。
- [ ] 修改密码或撤销后，旧会话下一次请求失效。
- [ ] 附件跟随所属分享权限；多分享共用附件授权正确。
- [ ] 未发布引用保留文字但不可跳转。
- [ ] 管理端无公开注册；仅指定 GitHub 账号可登录。
- [ ] 设备可单独撤销；恢复作者后旧会话失效。

### 18.5 评论、统计与备份

- [ ] 评论默认关闭，按页面开启；先审核后展示。
- [ ] 评论通知邮件可退订；SMTP 失败不影响评论。
- [ ] 统计排除作者和授权设备；默认保留 90 天。
- [ ] 每日备份保留 7 份；本地和 S3 均可恢复。
- [ ] 备份加密；恢复先到隔离临时实例。
- [ ] 发布历史可预览和恢复；恢复后暂停自动更新。

### 18.6 部署与性能

- [ ] x86-64 与 ARM64 镜像均可启动。
- [ ] 反向代理 HTTPS、根路径部署、转发头正确。
- [ ] 初始化向导只出现一次；完成后入口关闭。
- [ ] 2 核 / 4 GB 下达到第 17 节目标。
- [ ] 升级前检查备份；失败可回滚上一镜像。

## 19. 实施阶段

| 阶段 | 内容 | 交付 |
| --- | --- | --- |
| M0 | 仓库脚手架、共享类型、数据库迁移、Docker 双架构 | 可启动空服务 |
| M1 | 设备授权、初始化、插件发布单篇、HTML 清洗、资源库 | 单篇普通分享可读 |
| M2 | 博客根目录、文章、首页、导航、标签、归档、RSS/sitemap | 博客可浏览 |
| M3 | 公式、Mermaid、数据库快照、块引用、灯箱、代码复制 | 原生显示验收 |
| M4 | 版本历史、恢复、设备接管、防覆盖、失败重试 | 发布可靠性验收 |
| M5 | 评论、统计、搜索兜底、备份恢复、性能验收 | 完整首版 |

每个阶段结束提交可运行版本和对应测试；不以“代码写完”代替验收。

## 20. 已确认的实现选择

以下选择不改变已确认需求，已由用户在 2026-12-03 的设计批准轮确认：

1. **数据库视图**：采用静态表格快照，保留文本和搜索；其他视图退化表格。
2. **Mermaid**：采用本地脚本客户端渲染，不引入无头浏览器。
3. **搜索短查询**：采用 `LIKE` 兜底，不引入中文分词词典。
4. **正文存储**：按 D115 存 SQLite，不单独使用正文文件库。
5. **博客文章地址**：默认易读别名，文档 ID 作为兜底；旧别名 301。
6. **备份加密格式**：AES-256-GCM，不引入 `age` 等额外二进制。

## 21. 风险

- 数据库视图快照的列类型和交互复杂度可能被低估；M3 需要单独样本验收。
- Mermaid 客户端渲染在低端手机和超长文档上可能卡顿；需要懒加载和超时降级。
- 思源导出在不同版本间可能变化；需要固定支持版本并在升级时跑兼容测试。
- 1 万篇 / 100 GB 的性能目标尚未实测；M5 必须用合成数据验证。
- 反向代理和 OAuth 配置错误是部署失败的主要来源；初始化向导需给出可诊断提示。
- 备份密钥丢失不可恢复；部署文档必须明确提示。

## 22. 下一步

1. 设计文档已确认；如后续发现冲突，按变更记录调整，不静默改变已批准范围。
2. 第 20 节的实现选择已确认，采用推荐方案。
3. 进入实现计划，从 M0 开始；实现计划确认前不编写产品代码。
