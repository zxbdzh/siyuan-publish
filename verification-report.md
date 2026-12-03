# 思源发布站：隔离验证报告

2026-12-03。验证对象为思源 HTML 导出产物、Neo 主题资源与 SQLite FTS5 中文检索。使用的全部是合成内容，未读取现有私人笔记。

## 1. 验证环境

- 思源内核：`D:/software/SiYuan/resources/kernel/siyuan.exe`，版本 3.8.11
- 工作区：`F:/tmp/siyuan-publish-spike/ws`（独立临时目录）
- 端口：16806（避开本机现有 6806）
- 内容：合成笔记本，含标题、段落、列表、任务列表、引用、表格、代码块、行内公式、公式块、Mermaid、图片、附件
- 导出目录：`F:/tmp/siyuan-publish-spike/out`

**与 D134 的偏差：** D134 约定用 Docker 启动临时思源。本机 Docker Desktop 守护进程未运行（`npipe:////./pipe/dockerDesktopLinuxEngine` 不存在），启动它会抢占当前桌面焦点。改用同版本内核二进制、独立工作区和独立端口达到同等隔离。Docker 镜像内的行为仍需在部署验收时复测。

## 2. 实机结论

### 2.1 HTML 导出产物

- `POST /api/export/exportHTML` 接受 `{id, pdf, savePath}`，返回的 `data.content` 是 HTML 片段，同时把资源写入 `savePath`。
- `POST /api/export/exportPreviewHTML` 同样返回片段。两者都不含 `<style>`、`<link>` 或 `<script>`，页面外壳、样式引用和脚本都要发布端自己生成。
- `exportHTML` 保留思源块结构（`data-type="NodeParagraph"`、`.protyle-wysiwyg` 等），需配合 `stage/build/export/base.css` 与主题 CSS 才能还原外观。
- `exportPreviewHTML` 输出语义化标签（`h1`、`p`、`ul`、`table`），更干净，但思源主题 CSS 的选择器以 `.protyle-wysiwyg` 块结构为主，语义化标签拿不到同等主题外观。**发布链路选 `exportHTML`，再做白名单清洗。**
- 导出的 HTML 和预览都保留 `data-node-id`、`updated` 等属性，可用于链接改写、锚点和增量比对；发布前应移除 `contenteditable`、编辑器图标等交互残留。
- 行内公式是 `<span data-type="inline-math" data-content="...">`，公式块是 `<div data-subtype="math" data-content="..."><div spin="1"></div></div>`；Mermaid 是 `data-subtype="mermaid"` 且内容在 `data-content` 中。静态导出不预渲染，原样发布只会看到空白占位。

### 2.2 导出体积

单篇合成文档的完整导出目录：

| 目录 | 体积 | 内容 |
| --- | --- | --- |
| `stage/protyle` | 33 MB | mermaid、lute、mathjax、pdf、echarts、highlight 等运行时 |
| `appearance` | 4.6 MB | 全部主题（含 Neo 1.2 MB）、字体、图标 |
| `assets` | 2 KB | 本文图片与附件 |

单篇导出合计约 37.6 MB，其中约 37 MB 与文档内容无关，且每次导出都会重复复制。**不能按文章各保存一份完整导出目录**：1 万篇会达到数百 GB。发布端必须把运行时、主题和字体作为全站共享资源只存一份，文章目录只保留正文 HTML 与该文实际引用的附件。

导出还会复制工作区里安装的**全部**主题，而不是当前主题；发布端要按需挑选，不能照单全收。

### 2.3 Neo 主题

- Neo `theme.json` 声明 `minAppVersion: 3.8.11`，支持 `light` / `dark` 两种模式。
- `theme.css` 约 1.2 MB，亮暗色共用同一文件，通过 `[data-theme-mode=light]` / `[data-theme-mode=dark]` 切换变量。发布页面只需在根元素设置该属性，不必准备两套 CSS。
- 主题目录还带 `assets`、`styles`、README 等文件；市场安装同样会带非 CSS 文件。发布端只应复制 `theme.css` 和 CSS 实际引用的字体/图片。
- 本次只验证了资源存在与选择器结构，**没有做浏览器逐像素对照**；真实外观验收仍需代表性样本。

### 2.4 公式与 Mermaid

- 服务端用 KaTeX 0.16.22 渲染 `a^2 + b^2 = c^2` 成功，输出 2.1 KB HTML，`katex.min.css` 约 23 KB。发布时预渲染公式可行，不依赖浏览器。
- Mermaid 的浏览器库在导出包内（`stage/protyle/js/mermaid/mermaid.min.js`，约 5.5 MB，另含 7.5 MB 图标数据）。服务端预渲染需要无头浏览器，体积和内存代价高。**建议发布页使用本地打包的 Mermaid 脚本在客户端渲染，失败时保留源码块；不连接 CDN。**
- 思源自带的 `protyle-method.js` 会读取 `window.siyuan.config` 并动态加载 KaTeX/Mermaid，不能直接当作静态站脚本使用。

### 2.5 数据库视图

源码核查（v3.8.11 `kernel/model/export.go`）：导出时只把数据库定义与数据写成 `storage/av/<avID>.json`，正文里仍是 `NodeAttributeView` 占位节点，没有静态表格 HTML。访客端要靠思源前端脚本才能渲染。

这意味着数据库视图不能原样静态发布。设计阶段必须在以下方案中选一个：

1. 发布时按数据库数据生成静态表格快照，表格视图保真，看板/画廊等布局退化为表格；
2. 发布时用无头浏览器截图（D63 允许，但丢失文本与搜索）；
3. 随页面打包思源前端渲染器（依赖多、体积大）。

本报告不建议第 3 种；第 1 种更符合 D25 的“结果快照”和 D82 的可用性要求，但需要单独实现快照渲染器。

### 2.6 SQLite FTS5 中文检索

实测 SQLite 3.53.1：

| 方案 | 结果 |
| --- | --- |
| `tokenize='trigram'`，查询“发布站” | 命中 |
| `tokenize='trigram'`，查询“中文搜索” | 命中 |
| `tokenize='trigram'`，查询“思源”“博客”“文章” | **不命中**（少于 3 个字符） |
| `tokenize='trigram'`，查询“思源*” | 不命中，前缀语法不能补足短查询 |
| `tokenize='unicode61'`，查询“思源” | 不命中；整段中文被当成一个词 |
| `LIKE '%思源%'` | 命中 |

结论：FTS5 trigram 可用，但必须为 1—2 个字符的查询提供兜底。推荐 trigram 主索引 + 短查询 `LIKE` 扫描（1 万篇规模可接受），不引入中文分词词典。英文大小写由 trigram 正常处理。

## 3. 对已确认决定的影响

- **D113 不变，补充实现约束：** 继续使用 `exportHTML`；服务端必须做共享资源去重、主题按需提取、编辑器属性清洗，并额外渲染公式/Mermaid。
- **D116 需要补充：** trigram 不能覆盖 1—2 字查询，索引方案要包含短查询兜底；写入时预分词仍可作为备选，但首版不必引入。
- **D127 不变，补充依据：** Neo 单文件同时支持亮暗色，发布端设置 `data-theme-mode` 即可切换；实际外观仍需样本验收。

## 4. 尚未验证

- 2 核 / 4 GB 下的冷启动、文章打开和搜索耗时（D92、D95、D98 仍是验收目标）。
- 桌面与移动端的同步事件投递、导出就绪时点（见 `sync-hook-research.md`）。
- 数据库视图的真实导出与快照渲染。
- 真实 Neo 页面的浏览器逐像素对照。
- Docker 镜像内的导出行为与 ARM64 构建。
- 代表性真实笔记的特殊块兼容性（需按 D84 另行确认后读取）。

## 5. 复现步骤

1. 用独立工作区启动思源内核，指定非 6806 端口和访问码。
2. 在临时工作区创建合成笔记本与文档，覆盖第 1 节列出的块类型并上传图片、附件。
3. 调用 `/api/system/loginAuth` 取得会话 Cookie，再调用 `/api/export/exportHTML`（带 `pdf: false` 和 `savePath`）与 `/api/export/exportPreviewHTML`。
4. 检查导出目录的文件清单、体积、主题文件和 HTML 片段中的公式/Mermaid 占位。
5. 用 Python 内置 `sqlite3` 建立 FTS5 trigram 表，分别检索 2 字、3 字和英文关键词。
6. 用 Node + KaTeX 渲染一条公式，确认不依赖浏览器。

验证结束后删除临时工作区、导出目录和主题克隆，不进入产品仓库。
