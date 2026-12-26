---
name: yangmao-geo-seo
description: 羊毛团 ymtuan.live GEO/SEO 运营入口。负责关键词树维护、页面规划与防蚕食、内链与索引卫生（sitemap/robots/llms.txt）、GSC/Bing 日周复盘、AI 引用抽样及站外分发草稿。成文、核验与发布交 yangmao-blog。
---

# 羊毛团 GEO/SEO 运营

本 Skill 是 `$yangmao`（[羊毛团总路由](../yangmao/SKILL.md)）下的搜索与增长规划工位（规范目录 `J:/PigeonYang/yangmao-ops/skills/yangmao-geo-seo`）。目标、指标、关键词树、内链、索引卫生与周节奏由[GEO/SEO 长期运营方案](../../docs/operations/2026-11-17-geo-seo-operations-plan.md)管辖，开机先读该方案及 [PROJECT_STATE.md](../../PROJECT_STATE.md)、[TASKS.md](../../TASKS.md)。

**岗位分工**：搜索专员采 GSC/Bing 数据 → 固定 COO 会话交付 16:00 报告 → 品牌负责人解读并决定内容/渠道动作 → 写手拥有措辞 → 技术索引/工具故障转 CTO；额外联网研究须站主批准。

## 与博客工位的边界

| 本 Skill（GEO/SEO） | [羊毛团博客维护](../yangmao-blog/SKILL.md) |
| --- | --- |
| 选哪个词、定哪个 slug、页面类型、内链规划、下一篇更新谁 | 读信源、建 `brief.md`/`facts.json`、写稿与改稿 |
| 索引卫生检查（sitemap / robots / llms.txt）与优化提案 | 后台审核发布、英文双语上线与 `src/topics.ts` 专题归属 |
| GSC/Bing 日周复盘、AI 引用抽样、站外分发草稿与日志 | 已上线文章公开读回 |

交接方式：按[页面计划模板](references/templates.md)交出「主词 / 意图 / slug / 页面类型 / 页面任务 / 必核事实 / 内链 / 优先级」，只收回已上线 URL 做复盘。选择性使用 `blog-refresher`（查线上文章还缺读者哪个下一问）与 `proof-kb`（区分官方条款与带日期实测）。

## 六项核心工作

1. **关键词与页面规划**：
   - 按方案来源顺序收词（GSC 未建专属页的查询、读者提问、高频产品/价格词、当日素材池 `docs/operations/sources/pool/` 等，遵守 **YM-INTAKE-1.2**，未核线索只作需求信号不当发布事实，缺证退采集不重扫）。
   - 需求分级标 `[联想]`/`[观]`/`[推]`/`[未]`；无真实工具或 GSC 数据时搜索量/难度写「未知」。
   - 按意图归组防蚕食：提 slug 前先查线上 `sitemap.xml` 与 `src/topics.ts`，一意图一页，同义词并入旧页，严禁模板化批量铺薄页。
   - 产能测量期记录至 `docs/operations/seo/capacity/YYYY-MM-DD.md`（只记实测耗时，未知留空）。
2. **内链与父主题**：每篇新文上线指定父主题与至少 2 篇应链向它的旧文（锚文本用目标主词），旧文改链交博客工位；改 `src/topics.ts` 属源码变更，需部署授权。
3. **索引卫生检查**：获授权时核查线上 `sitemap.xml`、`robots.txt`、`llms.txt` 与抽样页面，上报演示页、空页、薄标签页（< 3 篇）、与首页口径不一致文案及缺失 canonical/JSON-LD；未经授权不改代码、D1 或 Cloudflare 设置。

<a id="daily-organic-search-decision-1600-beijing-coo"></a>
<a id="daily-organic-search-decision-1600-beijing"></a>
4. **每日自然搜索决策（北京时间 16:00）**：
   - 同时读取 GSC 网页表现与 [Bing Search Performance](https://www.bing.com/webmasters/searchperf?siteUrl=https://ymtuan.live/)（优先 28 天窗口，保留平台原始标签），在当日 `search.md` 分引擎分两行登记：引擎、属性、面、窗口与实际数据截止日、观测时间、展示、点击与来源（无数据填 `null`，仅显示 0 时填 `0`；绝不混加滚动窗口或把直访/sitemap 当搜索点击）。
   - **先复查昨日动作**（仅在数据覆盖改动日期后评估），对比同 URL 同语言：双引擎无曝光先查收录，有展示无点击查词表/平均排名/样本量。同步按[落地页核查](../../docs/operations/2026-11-17-geo-seo-operations-plan.md#71-landing-page-checks)与[关键词雷达交接](../../docs/operations/seo/keyword-radar/README.md)推进当日最高价值动作（含非博客页可用性故障，不等流量才报 CTO 复现）。
5. **每周复盘与月度 AI 引用抽样**：
   - 周复盘按[GSC 性能报告流程](references/gsc-performance.md)读固定窗口数据，产下周新建与更新优先级存 `docs/operations/seo/reviews/YYYY-Www.md`（无数据时如实写明数据不可用）。
   - 月度 AI 引用抽样按[固定问题表](references/ai-citation-questions.md)逐一询问各 AI 搜索产品并记录引用、URL 与准确度至 `docs/operations/seo/ai-citations/YYYY-MM.md`（未测标 `not_run`）。
6. **站外分发草稿与规范加链**：先回答提问再自然附一条相关页面与关系披露。输出站外多平台稿前运行：
   ```powershell
   python -X utf8 scripts/distribution-links.py articles docs/operations/seo/offsite-drafts/YYYY-MM-DD
   python -X utf8 scripts/distribution-links.py articles docs/operations/seo/offsite-drafts/YYYY-MM-DD --check
   ```
   单平台或评论用 `copy PLATFORM INPUT OUTPUT`；在内部源头保留规范官网 URL。

## 纪律红线

- 绝不编造搜索量、难度、排名、展示、点击、引用或外链；GSC 平均排名为加权均值，不写成固定名次。
- 无实质内容更新绝不伪刷新 `dateModified`、`verified_at` 或 sitemap `lastmod`。
- 严禁买链、站群、自动灌水、隐藏文本或关键词堆砌；不授予发布、部署、改码、定时、外站发帖或开启支付权限；遇认证挑战/拒访/限流即停并继续本地工作。
