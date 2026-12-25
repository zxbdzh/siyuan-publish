---
name: lov-app-optimizer
description: 思源发布插件出现卡顿、启动慢、切篇等待、后台反复同步或内存持续增长时，用只读运行时诊断定位原因。普通 UI 修改无需启用。
license: MIT
---

# 思源发布运行时诊断

只采用上游的只读诊断方法。不要安装或运行上游清理工具，不写个人配置，不采集令牌、笔记正文或私有链接。

1. 确认实际使用的思源前端、版本、插件构建和站点。用同一份合成数据重现一个可观察的慢操作，记录触发动作、文档与附件规模、冷热缓存及网络。区分桌面 Electron、浏览器与移动端。
2. 比较前台空闲、一次目标操作、关闭后空闲以及相关周期事件。按时间关联用户等待、渲染线程长任务与内存、请求和导出次数、文档数量。对照未触发插件的同条件样本，区分宿主和插件开销。
3. 从触发点跟踪到可操作或提交结果。菜单看 `apps/plugin/src/index.ts` 与 `document-home.ts`，导出和转发看 `siyuan-document.ts`、`siyuan-transport.ts` 和 `site.ts`，后台看 `kernel-events.ts` 与 `auto-scheduler.ts`。分开记录本地等待、网络与站点处理，缺失的区间标明未知。
4. 对每个怀疑点设计反例。按顺序检查过期工作、重复请求、随规模扩大的遍历与并发、隐藏面板和卸载后仍运行的任务。只在时间、调用路径、工作量的变化吻合时判断因果。
5. 输出已测事实、源码事实、待验证假设和最小验证动作。修复时按 `performance-regression-verification` 同负载复测。不得为采样触发真实发布、撤下、清库或终止宿主。

根据 [lov-app-optimizer 上游版](https://github.com/lovstudio/skills/blob/4b67fd1821fb2648e9a849ea9af219cc6e962ff9/skills/app-optimizer/SKILL.md) 适配思源发布，见 [MIT 许可](LICENSE)。
