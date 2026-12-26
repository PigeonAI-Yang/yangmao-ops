---
name: yangmao
description: 羊毛团项目统一总入口（$yangmao）。按用户意图路由到团队分工、工作台、资讯采集、品牌写作、博客维护、省钱工具、GEO/SEO、日报视频、咩酱动态素材、运营复盘或事实校对子 Skill。
---

# 羊毛团（项目总路由）

- **规范仓库（技能与工具真源）**：`J:/PigeonYang/yangmao-ops` · 路由文件：`skills/yangmao/SKILL.md`。
- **业务数据与视频/品牌工作区**：`J:/PigeonYang/yangmao-workspace`（`docs/operations/`、`video/`、`brand/`、`data/`）。
- **官网代码仓（纯站点发布）**：`J:/PigeonYang/yangmao-web`（仅用于 `ymtuan.live` 站点代码、迁移与博客部署）。
- **开机必读**：先读 `AGENTS.md`、[PROJECT_STATE.md](../../PROJECT_STATE.md) 与 [TASKS.md](../../TASKS.md)，确认当前边界与进度。**按需只读命中的子 Skill，绝不一次通读全部工作流。**

## 工作流路由表

| 用户意图 | 路由子 Skill | 职责范围 |
| --- | --- | --- |
| 写/改羊毛团任何文案（品牌语感、X 短帖/串帖、工具合集、日报口播、X/网站长文、封面两行字、案例复盘） | [羊毛团品牌写作](../yangmao-copywriter/SKILL.md) | **唯一写作规范源**；写稿按体裁加载子模块与案例库 |
| 网站博客交付、资料包核验、日报采编台、21:9 封面、后台审核发布、英文双语上线 | [羊毛团博客维护](../yangmao-blog/SKILL.md) | 网站与采编交付工位（日报采编台见 `#daily-bulletin-copy-desk`） |
| 运营工作台操作、入台排期、一卡多稿、发布队列排查 | [羊毛团工作台使用手册](../yangmao-workbench/SKILL.md) | AI 默认走业务接口；写后回读原单，回执不明先对账；界面供人和视觉验收 |
| 一轮资讯采集（X Lists / 论坛 / 官方源 / 社区）、证据分级、素材池与 SQLite 同步 | [羊毛团资讯采集](../yangmao-intake/SKILL.md) | **唯一采集方**；下游只读素材池不另行开搜 |
| 日报视频制作、OpenMotion 剪辑、配音字幕、390px 审核、四比例封面 | [羊毛团日报与视频制作](../yangmao-daily-video/SKILL.md) | 消费定稿文案，媒体优先，导出简体/X/繁体版 MP4 |
| 咩酱透明动态表情与关键帧 MOV | [咩酱动态素材](../yangmao-miejiang-motion/SKILL.md) | 参考图生关键帧与独立透明动画验收 |
| 省钱工具卡片新增/修订、双语字段与目录核对 | [羊毛团省钱工具维护](../yangmao-saving-tools/SKILL.md) | 发布后按项目标识核查中英双语目录 |
| 选词、页面规划、内链、索引卫生、GSC/Bing 复盘、AI 引用抽样 | [羊毛团 GEO/SEO 运营](../yangmao-geo-seo/SKILL.md) | 管页面决策与搜索效果；成文与发布交 `yangmao-blog` |
| X 主帖离线包、授权发布与回执核对 | [羊毛团 X 主帖发布](../../../skills/x-publish-workflow/SKILL.md) | 基于已就绪 P 卡准备、移交与对账 |
| 每日/每周运营复盘、流量/播放数据与次日行动 | [羊毛团运营复盘](../yangmao-operations-review/SKILL.md) | 指定负责人汇回执、品牌负责人做内容与增长决策 |
| Fact checking for submitted Yangmao copy | [Fact-check workflow](../yangmao-coo/SKILL.md) | Keep the submitted draft read-only and append a separate record below it. |
| 搭建/恢复团队、岗位分工、模型与宿主机绑定 | [羊毛团团队分工](../yangmao-team/SKILL.md) | 岗位花名册、交接模板与 CEO/站主红线 |

## 全局共用标准与资产入口

- **运营总纲**：[docs/operations/README.md](../../docs/operations/README.md)（方案层级与版本管理索引）
- **共用内容标准**：[资讯采集与素材池方案](../../docs/operations/2026-11-17-x-source-plan.md)（YM-INTAKE-1.2） · [优惠价值标准](../../docs/operations/2026-11-17-offer-value-standard.md) · [本地资讯资料库](../../docs/operations/material-library.md)
- **写作与视觉衔接**：[写手独立性](../yangmao-blog/SKILL.md#editorial-independence) · [爆款与封面六问](../yangmao-blog/story-and-cover.md)
- **品牌与角色资产**：[核准 VI 羊头规范](../../brand/identity-v1/README.md) · [咩酱角色标准目录](../../brand/miejiang/README.md)（现行成女比例标准与保守版表情/动作索引；GIF 与 Codex 更新暂停）

## 跨流程铁律

1. **按需路由、不越权**：只加载并执行本次请求对应的工作流（写博客不顺带做视频，做 SEO 规划不顺带发布）；本路由不授予定时、部署、发帖或开启商城支付权限。
2. **Review authority:** The fact checker appends evidence without changing submitted copy. The brand director owns final copy review; the CEO owns release coordination. Only completed videos go to the owner for final review.
3. **仅四类合法停止**：登录墙、验证码、401/403 拒绝、发布防重；禁止自造校验熔断，未知次要细节不阻塞发布。
4. **商城与支付默认关闭**：未经站主明确授权，持续保持 `SALES_ENABLED=false` 与支付停用。
5. **扩展新工作流**：在 `skills/` 下独立建子 Skill 并在本表登记，保持全局唯一入口 `$yangmao`，不把子流程细则抄写进总入口。
6. **技术故障与需求提单铁律（2026-12-27 站长亲定，程序员 Bot 已彻底退役）**：
   - 原程序员 Bot 已关闭退役，**严禁再向原程序员 Bot 派发开发或排障任务**；后续开发与修复统一由**外部编程 AI 接 GitHub Issue** 实施。
   - 全团队任何岗位遇到技术故障或功能需求，一律按归属仓库提交**面向外部 AI 的自包含 GitHub Issue**（禁止只留在聊天或 Orca Item 里，禁止裸写内部单号或“见群聊”，严禁贴密钥/Cookie/Token）：
     - **工作台（8774）/ Chrome 扩展 / 视频脚本 / 共享技能 / 采集与发布自动化工作流** → `PigeonAI-Yang/yangmao-ops`
     - **官网 `ymtuan.live` 页面 / 博客 / D1 迁移 / SEO / 前台静态资源** → `PigeonAI-Yang/yangmao-operations`
   - 推荐统一使用自带仓库路由、双时区时间戳、脱敏校验与外包验收条款的一键脚本提单（提完把 Issue 链接同步 CEO 知晓）：
     ```powershell
     pwsh -NoProfile -File J:\PigeonYang\yangmao-ops\scripts\report-issue.ps1 `
       -Target ops -Kind bug -Severity P1 -Module '<模块>' -Role '<岗位>' `
       -Title '<一句话标题>' -Summary '<现象与影响>' -Repro '<复现步骤>' `
       -Evidence '<脱敏日志/接口/库读数>' -Expected '<期望行为>'
     ```
     （官网问题改用 `-Target web`，功能需求改用 `-Kind feature`；也可直接在 GitHub 对应仓库用 `.github/ISSUE_TEMPLATE/` 表单提交。）
