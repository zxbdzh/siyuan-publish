# 思源发布站：思源官方同步事件调研

2026-12-03。静态核查固定于官方 [SiYuan v3.8.12](https://github.com/siyuan-note/siyuan/releases/tag/v3.8.12)，提交 `c901a60323f3ad22867145f16ace0cface627b5a`。此处是证据样本，不是新项目已选定的最低支持版本。

## 官方源码确认

- 插件事件 `sync-start`、`sync-end`、`sync-fail` 分别对应实时同步消息的 `code=0/1/2`。`sync-end` 表示思源报告成功，不包含变更文档清单，也不能用来判断上传、下载或云端是否产生新版本。[前端事件映射](https://github.com/siyuan-note/siyuan/blob/v3.8.12/app/src/dialog/processSystem.ts#L531-L537)、[内核同步结果广播](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/sync.go#L37-L72)
- 桌面分支在找不到 `#barSync` 时会直接返回，早于插件事件发送。移动端有收到消息后调用同一处理函数的路径，不存在上述工具栏早退条件；这不保证在后台、休眠或断线期间收到。[桌面早退与事件发送](https://github.com/siyuan-note/siyuan/blob/v3.8.12/app/src/dialog/processSystem.ts#L477-L537)、[移动端消息入口](https://github.com/siyuan-note/siyuan/blob/v3.8.12/app/src/mobile/util/onMessage.ts#L207)
- 事件派发给当时已注册的插件监听者，未见历史重放；同步广播可到多个主前端会话。启动时可能漏收，同一次同步也可能由多个插件实例收到。[插件事件派发](https://github.com/siyuan-note/siyuan/blob/v3.8.12/app/src/plugin/EventBusCore.ts#L187-L198)、[WebSocket 广播](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/util/websocket.go#L94-L100)
- 完整同步路径在仓库操作返回后广播成功，广播后仍有后续处理。事件未提供导出就绪凭据。思源另有资源按需下载设置，即使同步成功，发布需要的图片或附件也不一定已落地。[同步处理顺序](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/sync.go#L386-L400)、[资源下载模式](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/conf/sync.go#L20)、[延后下载清单](https://github.com/siyuan-note/siyuan/blob/v3.8.12/kernel/model/asset_download.go#L63-L79)
- 上游曾修复主动同步接口误报成功和失败时提前更新时间的问题。不能跨版本把 `performSync` 的响应或 `getSyncInfo.synced` 当成发布就绪凭据，也无须为了更新网站强制发起思源同步。[官方 issue #21644](https://github.com/siyuan-note/siyuan/issues/21644)

## 设计建议（不新增已确认需求）

1. 授权的发布端用 `sync-end` 尽早发起变更检查；保留 D15 已确认的约 30 秒编辑静默兜底和手动立即发布。在插件启动或恢复运行时对比上次成功版本，补漏掉的事件。`sync-fail` 不走同步成功触发路径，也不阻断 D15 的本地兜底。
2. 只检查已配置的博客和自动更新分享，不把固定版本改成自动更新。不因事件本身认定有变更；相同发布内容去重。不同设备若提交不同内容，避免旧任务覆盖已发布的新版本；发布端分工尚未确定，不能只靠去重代替这一规则。
3. 发布正文、目录和所需附件完整校验后，服务才一次性切换访客可见版本。资源缺失或读取失败时，保留上次完整版本，提示缺什么并重试。不仅要区分暂时读不到与真正删除，也不能因暂时读不到而错误撤下博客文章。

## 实机验证边界

- **投递**：在候选最低版本与当前版本上验证桌面和移动端的手动、自动、启动同步；覆盖插件后加载、多个窗口、断线和手机前后台切换。记录事件是否到达、是否重复。
- **就绪**：使用隔离测试数据，从另一端修改正文、移动或删除文章、添加按需下载附件；记录 `sync-end` 后首次导出、目录和资源读取的实际结果。静态核查未确认证文/索引的就绪时点、移动后台可靠性或最低支持版本。
- **发布验收**：漏事件可补查，重复信号不产生重复版本，附件不齐不换版，旧任务不覆盖新版本。不在当前使用的思源工作区触发同步或安装测试插件。
