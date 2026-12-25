# 思源发布插件开发

修改或评审 `apps/plugin` 及影响插件的接口时，动手前按下表读取对应技能。命中多项时合并验收。项目内的文件可直接使用，无需全局安装。

| 改动或问题 | 必读技能 | 交付依据 |
| --- | --- | --- |
| 文档树右键、子菜单、更多操作 | [ux-menus](tools/siyuan-publish-dev/skills/ux-menus/SKILL.md) | 单篇、笔记本、多选与手机的入口差异，真实宿主截图 |
| 加载、发起请求、发布、更新、导出、同步 | [performance-regression-verification](tools/siyuan-publish-dev/skills/performance-regression-verification/SKILL.md) | 受影响场景的请求量、正确性和性能对照 |
| 弹窗、确认、菜单切换到面板、焦点与返回 | [ux-modals-and-dialogs](tools/siyuan-publish-dev/skills/ux-modals-and-dialogs/SKILL.md) | 关闭、取消、重开及键盘操作，标题与正文分隔截图 |
| 排查卡顿、后台重复工作或内存增长 | [lov-app-optimizer](tools/siyuan-publish-dev/skills/lov-app-optimizer/SKILL.md) | 可重放的操作、分段耗时与主要开销的证据 |

界面改动可结合 `product-ui`，性能故障可结合 `diagnosing-bugs`。宿主的原生组件、主题和可用 API 以 [plugin.json](apps/plugin/plugin.json) 声明的支持范围为准。

## 验收

- 复用 [插件测试](apps/plugin/test/) 中的 `takeover`、`blog-scan` 和 `kernel-events`，按受影响行为补断言。仅打开单篇或多选右键菜单时，站点请求必须为零。单篇公共菜单收为「分享与发布…」和「博客操作」两个入口，博客操作最多增加一级子菜单。
- 性能数字以[工程验收表](docs/superpowers/specs/2026-12-13-publish-upgrade-acceptance.md#建议验收线)为准。顶栏面板在 150 毫秒内响应，95% 在 800 毫秒内可操作。右键入口单独计时。未做实机对照时明示缺口，不能据模拟测试宣称提速。
- 提交前核对受影响的测试结果和未覆盖场景。技能包仅供开发使用，不放入思源插件的运行依赖和发布包。
