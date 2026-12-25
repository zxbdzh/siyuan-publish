---
name: performance-regression-verification
description: 思源发布插件变更菜单加载、发布、更新、导出、同步或关联请求，评审性能优化与回退时使用。用相同负载验证耗时、工作量和正确性。
license: MIT
---

# 插件性能回归验证

1. 改前选出受影响的路径。记录基线提交、宿主和插件版本、站点版本、设备、数据量、网络和缓存。按 `docs/superpowers/specs/2026-12-13-publish-upgrade-acceptance.md` 的「建议验收线」选预算，按 `docs/superpowers/specs/2026-12-17-plugin-update-design.md` 选慢站、取消、重试和兼容场景。
2. 选用户能观察到的起止点。右键和顶栏分开计时。分别记录点击到面板响应和到目标可辨认且可操作。目录更新计到核对清单可用。另记思源内核、站点请求、正文导出、字节和状态写入次数。
3. 在现有 Vitest 用例里验证工作量和副作用。使用可控制完成顺序的请求，验证等待中可见、同一设备同一文档复用在途查询、切篇不串结果、未确认不上传。无改动且无需恢复或定期核对的空同步不查完整成员，等价状态不重写。无法确认变更范围时执行完整核对，不能用省略权限、草稿或附件检查换速度。
4. 性能改动在相同的真实环境按同一脚本复测，区分冷缓存、回访与慢网。交互每组串行至少 20 次，报告中位数、P95、最慢值及失败样本。CI 断言确定性的工作量和结果，实机验证毫秒预算。
5. 交付时逐场景给出「版本与环境、目标、改前、改后、正确性、结论」。仅模拟过的写明未实测，缺同条件基线时报告绝对值及差异，保留回归用例。

根据 [performance-regression-verification 上游版](https://github.com/andrewsrigom/agent-skills/blob/a398a5d6a299c8c7eece5bc73cfdcd3aed415c49/performance/performance-regression-verification/SKILL.md) 适配思源发布，见 [MIT 许可](LICENSE)。
