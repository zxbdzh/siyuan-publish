# 思源发布插件的菜单与性能技能评估

2026-12-25 · 调研基线为 `b0c4c01`、[插件 0.3.2](apps/plugin/plugin.json) 和两张桌面截图。四项技能现已按思源宿主适配，开发时按 [AGENTS.md](AGENTS.md) 选择。本文保留调研时的静态分析，末尾补充本轮实现与模拟回归结果。

**优先试用 `ux-menus` 和 `performance-regression-verification`。** 前者用于改文档树入口，后者用于验证用户实际等待了多久。涉及弹窗或持续卡顿时，再分别查阅另外两项。四项都属于开发辅助，不需要打进插件包。

## 四个候选如何取舍

| 技能与原文 | 原文提供的约束 | 在本仓库的用法与限制 |
| --- | --- | --- |
| [Uxcel · ux-menus](https://github.com/Uxcel-Lab/product-skills/blob/49cb7f607f5dda0e14b5587bd4a4594d9d41c0b5/ux/components/menus/SKILL.md) | 按右键对象筛选动作，常用项靠前，相关项分组。用短动词说明结果，级联默认只加一层，右键之外也有可见入口。 | **首选，改菜单时用。** 沿用思源菜单的尺寸、图标和主题，不照搬通用的 48 像素尺寸或阴影。它不替项目判断哪个动作最常用。 |
| [andrewsrigom · performance-regression-verification](https://github.com/andrewsrigom/agent-skills/blob/a398a5d6a299c8c7eece5bc73cfdcd3aed415c49/performance/performance-regression-verification/SKILL.md) | 改前固定场景、指标与门槛。改后对比相同路径、环境和数据，检查慢样本、正确性及资源消耗，报告噪声和残余风险。 | **首选，改加载、更新或同步时用。** 套用下表的现有预算。[核对清单](https://github.com/andrewsrigom/agent-skills/blob/a398a5d6a299c8c7eece5bc73cfdcd3aed415c49/performance/performance-regression-verification/references/regression-checklist.md)短，适合代码评审。需项目提供计时和自动化断言。 |
| [Uxcel · ux-modals-and-dialogs](https://github.com/Uxcel-Lab/product-skills/blob/49cb7f607f5dda0e14b5587bd4a4594d9d41c0b5/ux/components/modals-and-dialogs/SKILL.md) | 先判断是否需要弹窗。确认框说明后果，按钮写明动作，提供退出方式，打开时移入焦点，避免叠加弹窗。 | **按需，改菜单到弹窗的切换时用。** 「最多两个操作」适合确认框。发布首页同时管理多个去向，应保留任务所需入口。危险操作不默认聚焦确认按钮。 |
| [LovStudio · lov-app-optimizer](https://github.com/lovstudio/skills/blob/4b67fd1821fb2648e9a849ea9af219cc6e962ff9/skills/app-optimizer/SKILL.md) | 固定构建、设备、网络、缓存与数据规模。同时测交互、资源、工作量和数据规模。先查无效工作，再看重复请求、并发上限与生命周期。 | **专项，定位真实卡顿时用。** 对照空闲、切文档、开关面板、同步结束。[Electron 核查表](https://github.com/lovstudio/skills/blob/4b67fd1821fb2648e9a849ea9af219cc6e962ff9/skills/app-optimizer/references/platform-adapters.md)区分宿主和渲染进程。完整套件依赖 Python 与配套模块，建议先审查脚本和配置写入范围，仅取只读诊断流程。 |

以上链接固定到核对过的版本。三个来源均提供 MIT 许可，见 [Uxcel](https://github.com/Uxcel-Lab/product-skills/blob/49cb7f607f5dda0e14b5587bd4a4594d9d41c0b5/LICENSE)、[andrewsrigom](https://github.com/andrewsrigom/agent-skills/blob/a398a5d6a299c8c7eece5bc73cfdcd3aed415c49/LICENSE)、[LovStudio](https://github.com/lovstudio/skills/blob/4b67fd1821fb2648e9a849ea9af219cc6e962ff9/skills/app-optimizer/LICENSE)。如复制原文，保留对应的版权和许可声明。

## 截图对应的验收建议

以下菜单文案和分组方案供改版时验证，已启用的约束见 [ux-menus](tools/siyuan-publish-dev/skills/ux-menus/SKILL.md) 与 [ux-modals-and-dialogs](tools/siyuan-publish-dev/skills/ux-modals-and-dialogs/SKILL.md)。

1. **控制宿主菜单占用。** 桌面单篇文档目前在「插件」下增加 [6 个同级命令](apps/plugin/src/index.ts#L418-L470)。建议先试「分享与发布…」和「博客操作 ›」两个入口。前者直达现有面板，后者分组放「发布到博客（含子文档）…」「仅更新新增和修改…」及根目录、自动更新、草稿操作。保留[完整发布与增量更新的区别](apps/plugin/src/index.ts#L1549-L1552)及撤下确认。先用真实操作频率验证顺序，避免让常用分享再多点一级。
2. **保留目标和状态边界。** [笔记本不显示单篇分享与草稿，多选不注入](apps/plugin/src/blog-root.ts#L17-L29)，移动端不展示桌面自动更新开关。文档树选中 B、编辑器打开 A 时，所有操作仍指向 B。异步返回不重排当前菜单，状态未知时不显示相反的确定动作，读取失败能重试。收起菜单或切文档后，迟到结果不能改写新界面。
3. **让菜单和弹窗交接清楚。** 第二张图同时出现发布弹窗和多级菜单，无法从静态图确定触发顺序。[思源最低支持版本 v3.8.11 的菜单实现](https://github.com/siyuan-note/siyuan/blob/v3.8.11/app/src/menus/Menu.ts#L1007-L1023)通常会在执行命令后收起菜单，也[支持原生子菜单](https://github.com/siyuan-note/siyuan/blob/v3.8.11/app/src/menus/Menu.ts#L1063-L1077)。分别验证鼠标、键盘和快速重复打开。弹窗出现时原菜单已收起，Tab 留在弹窗内，Esc 只退出当前层，关闭后焦点回到合理的触发位置。保留真实窗口截图，检查屏幕边缘、明暗主题和标题双分隔线。参考 W3C 的 [Menu and Menubar](https://www.w3.org/WAI/ARIA/apg/patterns/menubar/) 与 [Dialog (Modal)](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)。

## 如何验证慢在哪里

| 场景 | 已有依据 | 建议检查 |
| --- | --- | --- |
| 仅右键，未选命令 | [菜单构建](apps/plugin/src/index.ts#L418-L470)可能读分享、自动更新和草稿，绑定后[查分享会请求站点](apps/plugin/src/index.ts#L788-L791)。 | **新增建议**。仅展开父菜单时，插件发往发布站点的请求为 0。展开对应功能后才查需要的状态。分别统计思源内核调用和站点请求。 |
| 从右键点「分享」 | [分享入口](apps/plugin/src/index.ts#L1025-L1037)先取标题，成功路径依次请求[内部路径和可读路径](apps/plugin/src/blog-root.ts#L65-L72)。[博客入口](apps/plugin/src/index.ts#L1050-L1074)已有先开窗再补标题的范例。 | **新增建议**。单独测点击到面板响应、再到可操作，注入慢标题请求验证窗口能先出现。可延后显示标题，执行发布前仍需核实文档身份与范围。 |
| 从顶栏打开当前文档 | [已有验收建议](docs/superpowers/specs/2026-12-13-publish-upgrade-acceptance.md#L80-L89)使用两个各含百篇的分享和一篇博客。 | 面板 **150 毫秒内响应**，**95% 在 800 毫秒内**能辨认并操作目标。分别测[自动更新核实](apps/plugin/src/index.ts#L263-L315)和[分享、博客分区显示](apps/plugin/src/document-home.ts#L401-L424)。延迟一个接口 3 秒，检查独立信息是否可先显示，保护状态未明时不得放宽写入条件。 |
| 目录增量更新 | [已有验收建议](docs/superpowers/specs/2026-12-13-publish-upgrade-acceptance.md#L88-L97)限定已建立可信清单的 500 篇静态文章，每篇 10 KB。 | 改 2 篇只完整导出 2 篇，清单可操作 P95 ≤ 5 秒，中位等待较原同机基线至少减半。无变化时导出 0 篇。仍需核实范围和依赖，不能靠跳过权限、草稿或附件核对达标。 |
| 后台空同步 | [现有回归测试](apps/plugin/test/kernel-events.test.ts#L28-L87)覆盖三条自动分享、保存、失败恢复与状态读回。 | 无改动、无待办且未到定期核对时，整套成员查询 0 次。状态语义不变时不重复写文件。保留真正保存、失败恢复与定期核对。 |

[现有 CI](.github/workflows/ci.yml) 在推送和 PR 时通过 `pnpm test` 运行插件的 Vitest 用例。[顶栏与菜单测试](apps/plugin/test/takeover.test.ts) 检查百篇分享的首屏只取摘要、切篇不串结果、多选无命令和查询。单篇右键的断言现已收紧为两个公共入口、零站点请求，并验证原生子菜单和手机端入口。耗时另做实机验收。

**时间验收。** 在固定的真实思源版本和设备上分别测右键、顶栏、后台。每组交互串行至少 20 次，记录中位数、P95、最慢值与失败原因。20 次时 P95 取从快到慢第 19 次。冷、热缓存分列，慢网与正常网络分列。只显示窗口不能算完成。参考[旧版模拟宿主报告](docs/verification-0.2.0-rc1.md#L64-L84)及[慢站与取消场景](docs/superpowers/specs/2026-12-17-plugin-update-design.md#L95-L119)。历史数据不能证明本次卡顿原因。

## 引入范围

[项目技能包](tools/siyuan-publish-dev/skills/)包含四份中文适配版及各自的上游版本、许可。应用性能诊断仅保留只读方法，不分发 Python、清理脚本或跨会话配置。更新规则时以仓库中的源文件为准。

支持项目指令的客户端可按 [AGENTS.md](AGENTS.md) 直接读取。需要 Magpie 在当前检出目录列出这些技能时，在仓库根目录按需执行以下命令，已登记的项目或已导入的包跳过对应步骤。

```sh
magpie library project add .
magpie library project main-only . on
magpie library plugin import ./tools/siyuan-publish-dev agents=none
magpie library project plugin on . siyuan-publish-dev
magpie library project skills . --json
```

当本机已从该目录导入时，修改后执行 `magpie library plugin update siyuan-publish-dev` 更新分发副本，核对项目技能列表与源文件一致。无需改动思源插件的构建或安装。

## 本轮菜单与加载改造

2026-12-25 · 实现前基线为 `9804121`。对照使用同一台电脑、同一套 Vitest 3.2.7 测试宿主和相同的单篇文档数据，通过挂起标题查询或设备核实的 Promise 检查等待关系。

| 场景与指标 | 改前 | 改后 |
| --- | --- | --- |
| 单篇右键的公共菜单入口数 | 6 | 2 |
| 仅打开单篇右键菜单产生的站点请求数 | 1 | 0 |
| 标题查询尚未返回时，发布首页是否已经显示 | 否 | 是 |
| 设备核实尚未返回时，分享与博客区域是否已经显示 | 否 | 是 |
| 首次打开首页涉及的站点请求总数 | 4 | 4 |

首页的四类查询分别为保护状态、分享去向、设备身份和博客状态。保护状态与分享去向先启动，设备身份和博客状态在需要时核实。同一文档的在途查询共用 Promise，分享与博客区域收到各自结果后即可渲染。用户主动刷新时重新读取状态。四类查询在慢响应场景下各调用一次。

桌面单篇入口采用「分享与发布…」和「博客操作 ›」。博客子菜单保留发布、增量更新、根目录、自动更新和草稿操作。笔记本仅提供适用的博客操作，手机端保留手动分享与发布。打开面板前通过思源共享弹出菜单的 `remove()` 收起菜单，并为面板内的分享入口设置焦点。

永久回归覆盖旧面板晚到结果、切换文档、关闭后重开、慢设备与博客状态、标题晚到、慢请求期间手动刷新、取消、上传恢复，以及草稿读取失败后在菜单内重试。三个永久测试文件共 87 项，临时改前与改后对照各 3 项。插件 TypeScript 检查同时验证宿主 API 签名。

本轮数据验证菜单数量、请求次数及异步等待关系。真实思源窗口中的鼠标与键盘交接、150 毫秒响应和 800 毫秒可操作 P95 仍待实机验收。
