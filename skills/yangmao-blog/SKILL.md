---
name: yangmao-blog
description: 羊毛团博客与采编工位（ymtuan.live）。负责选题交接、资料包与证据核对、长文与日报采编交付、博客 21:9 封面配图、后台任务审核流与英文双语上线。纯写作心法与文体规范见 yangmao-copywriter。
---

# 羊毛团博客维护与采编工位

本 Skill 是 `$yangmao`（[羊毛团总路由](../yangmao/SKILL.md)）下的内容交付与网站维护工位，规范目录为 `J:/PigeonYang/yangmao-ops/skills/yangmao-blog`。只服务当前 `Cloudflare Worker + D1 + Static Assets` 架构（文章写入 D1 `posts`/`post_tags`，不引入 WordPress 或外部 CMS）。

## 按任务路由（按需加载，不默认通读）

| 你要做什么 | 必读模块 |
| --- | --- |
| 写任何羊毛团文案（语感、禁用词、结构、短帖/口播/长文） | [羊毛团品牌写作](../yangmao-copywriter/SKILL.md)（唯一写作真相源） |
| 交稿前过标题、封面、开头与画面衔接六问 | [爆款与封面六问](story-and-cover.md#six-questions-for-every-draft) |
| 写/改日报口播稿、伴生文章、安全写文件防 `$` 丢失 | [日报采编台](references/bulletin-desk.md) |
| 制作博客 21:9 封面图与正文解释配图（`YM-BLOG-IMAGES-1.4`） | [博客封面与配图](references/blog-images.md) |
| 发布/复核已上线中文文章的英文译本 | [英文双语发布](references/english-release.md) |
| 后台 `/admin/tasks`、`/admin/content`、父主题、CLI/远程部署与安全边界 | [后台操作与发布边界](references/admin-ops.md) |
| 关键词规划、页面排期、索引卫生与搜索复盘 | 交由[GEO/SEO 运营](../yangmao-geo-seo/SKILL.md) |

---

<a id="editorial-independence"></a>
## 写作独立性与审批分权

1. **文风归写手，方向归品牌，事实归证据**：
   - 所有文章与日报文案的最终措辞均由博客写手决定；只有站主的品牌定调约束文风。
   - 协调方、采集、制作、SEO 与审稿人只指出**具体错误、缺失条件或超宽/超长位置**（附出处与实测限制），**绝不替写手代写句子，也绝不把免责套话、固定对照句当过审门槛**。
   - 严禁在标题、署名、正文或交接稿中加注「AI 生成 / 人工撰写」标签。
2. **审批分权铁律（对齐 11-30 / 12-01 站主定调）**：
   - **短帖与网站文章**：经 **COO 内容审核**通过即可走正常后台流程发布，**绝不找站主审批**。
   - **视频内容**：仅视频成品交站主共审（剧本与中间版本不打扰站主）。
   - **英文译本**：已上线中文文章的英文翻译由编辑 AI 自行核对并通过 [英文双语发布](references/english-release.md) 直接上线，不建待审任务、不找人工审批。
   - **合法停止红线**：遇到登录墙、验证码、401/403 拒绝或发布防重时立即停止并如实报错；不自造校验熔断，不因次要细节未知阻塞发布。

---

<a id="choose-the-outputs-with-the-story"></a>
## 选题交接、素材取用与二轮补证

1. **唯一上游**：从当日素材池 `docs/operations/sources/pool/YYYY-MM-DD.md` 与 SQLite 资料库取材（由[资讯采集](../yangmao-intake/SKILL.md)统一产出，遵循 **YM-INTAKE-1.2**）。`use` 字段只是建议而非白名单；写手不自行重启 X List 或全量 W1 巡检（常青关键词页按授权可做单页定向补查）。
2. **一卡定产出与 `why-this-story`**：
   - 选题时按事件卡及最新变化决定载体（双语长文 / 简讯 / 伴生口播），并在交接中写明[为什么写这条](../yangmao-copywriter/SKILL.md#pass-the-editorial-judgment-to-the-writer)。
   - 同步把主线卡号与读者必答问题发回采集方启动[二轮定向补证](../yangmao-intake/SKILL.md#research-each-selected-lead)；审稿交接列出每条主线的卡号、核查渠道、所得证据与未决缺口。
3. **优惠价值与新模型评测标准**：
   - 优惠快讯、价格页、省钱工具页遵守[优惠价值标准](../../docs/operations/2026-11-17-offer-value-standard.md)：在 `facts.json` 写齐模型、额度、扣费单价、窗口、超额、条件与官方同口径基线，正文答清五问并过价值自查。
   - 新模型文章采纳采集方交付的 [YM-MODEL-BENCHMARKS-1.0](../yangmao-intake/references/model-benchmarks.md) 公开榜单结果（含弱项与版本配置），先用白话讲清对读者任务的意义，再把详细数据表和原链放后文或附录。
4. **复用团队已发 X 长文**：
   - 在每日编审时段读取 X 团队已发长文交接与采集 `close.md`（含昨日未闭环项），按原帖 ID 映射到单篇站内文章或既有任务（已有同主题页则更新/互链，不重复发）；复用全文与证据并改写为站内语境，走正常审校与英文发布。在站主恢复外链前，不为 X 长文或其引流帖/自评准备站内链接。
5. **免费 AI 权益卡**：13:00 编审时段按[免费 AI 权益流程](../../docs/operations/free-ai-benefits.md)根据官方证据维护双语权益卡。

---

<a id="start-from-the-readers-situation--2026-11-18-human-direction"></a>
<a id="understand-the-product-before-judging-the-offer--2026-11-18-human-direction"></a>
<a id="reader-facing-writing-standard--2026-11-17-human-correction"></a>
## 写稿三原则（简明执行版）

1. **从读者处境出发**：在 `brief.md` 用几行记清读者想做成什么、卡在哪、受什么预算/地区/设备限制、读完该做什么决定。省钱看总成本——能免费解决或不该买时，直接劝退，不为了折扣好看硬推付费。
2. **先懂产品再评优惠**：写陌生模型/工具前先交代「谁做的、长什么样、在哪打开、擅长什么任务、有什么硬限制」。**不按 Flash/Pro/Max/Lite 名字臆测能力或速度**，不拿低单价或高上下文代替实际可用性。AI Wiki 常青基础页遵循[AI 内容体系方案](../../docs/operations/2026-11-18-ai-content-system-plan.md)，先用人话讲清产品与核心动作，再讲配置与对比。
3. **直给答案、自然克制**：
   - 开头尽快兑现标题承诺（价格/入口/核心变化与关键条件），不让读者先爬完长表和科普才看到答案。
   - 长文遵循[X 与网站长文](../yangmao-copywriter/formats/long-read/SKILL.md)（一例贯通、同口径对比、原创中文深度长文 ≥ 3,000 汉字，短更正/翻译不硬凑）。
   - 未知次要细节记入 `facts.json`，**不要把缺口清单贴进正文**；影响决策的未知条件用一句白话点明即可。
   - 成稿按[爆款与封面六问](story-and-cover.md#six-questions-for-every-draft)和手机宽度通读一遍，确认无内部流程话术、无重复免责废话、标题/封面/正文一致。

---

<a id="daily-bulletin-copy-desk"></a>
## 日报口播采编台入口

本工位是全部常规日报与加更期文字稿的**唯一编辑责任方**。开写或改稿前：
1. 先读 [羊毛团品牌写作](../yangmao-copywriter/SKILL.md) 与 [日报口播](../yangmao-copywriter/formats/bulletin/SKILL.md)（遵守**方案 B 数字铁律**：口播稿写中文口语字，字幕/画面/封面/标题/简介一律阿拉伯数字）；
2. 再按 [日报采编台操作规程](references/bulletin-desk.md) 执行工作台取卡、七日结论去重、固定开场/片尾口令、伴生文章与安全写文件读回检查。

## 网站与安全红线速览

- **正文与数据**：写作规范与证据归 `brief.md`/`facts.json`；正式发布走 `/admin/tasks`（详见[后台操作与发布边界](references/admin-ops.md)），严禁直接用 SQL 改 `published=1` 或伪造审核记录。
- **商城与支付默认关闭**：内容维护期间持续保持 `SALES_ENABLED=false`、`ALIPAY_ENABLED=false`、`WECHAT_ENABLED=false`，绝不触碰支付密钥或开启销售。
- **资料库回写**：交稿与上线后，按[本地资讯资料库](../../docs/operations/material-library.md)保留原卡号并记录实际采用与实测结果（草稿不算发布）。
