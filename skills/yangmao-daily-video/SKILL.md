---
name: yangmao-daily-video
description: 羊毛团日报视频与封面制作总入口。消费采编台已审定的口播与画面文案，完成本地配音、对齐字幕、OpenMotion 剪辑、390px 手机审核、简体标准版/X 版/繁体 YouTube 版 MP4 导出及四比例封面交付。
---

# 羊毛团日报与视频制作

## 配图/素材目检铁律（2026-12-14 站长亲定，覆盖一切旧口径，凡经手图片素材一律适用）

1. **亲手看**：用图前必须逐张打开每张图片素材，用多模态视觉亲眼看图核内容——拦截页、404 页、空白页、品牌错配、图文不符、截图无有效信息的图一律不得入片。亲眼看过是用图前置条件，不是事后抽查。
2. **严禁替代判断**：严禁用文件体积、尺寸、文件名、格式元数据代替看图判断内容，体积大小与内容对错无关。
3. **目检顺序硬规定**：第一步必须先看完整原图全貌；第二步仅当整图里某处看不清、拿不准时，才以该位置为中心裁局部放大图细看。**严禁跳过看整图直接开裁**——没看全貌就裁等于不知道裁掉了什么，拿残片下结论是自欺。


本 Skill 是「羊毛团视频制作」与「羊毛团封面设计」的统一入口：视频脚本唯一真源在 `J:/PigeonYang/yangmao-ops/tools/daily-video/`，单期数据/模板/品牌素材在 `J:/PigeonYang/yangmao-workspace/`（`video/episodes/`、`video/templates/`、`brand/`）。操作单期前先读 [视频工作区规则](../../video/AGENTS.md) 与 [PROJECT_STATE.md](../../PROJECT_STATE.md) 中的视频条目。新媒体文件（图片、音频、预览、导出）存 [G 盘媒体库](../../docs/operations/material-library.md#本机媒体文件存放)，独立 OpenMotion 预览存 `G:/Yangmao-Media/video-previews/`。

## Closing rapid cuts (effective 2026-12-15)

After the core AI stories and before the fixed outro, run **免费实用工具精选** (at least 5 items), then **社区资讯与福利速览** (at least 5 items). Use one verified original screenshot and one complete approved sentence per item. Cut directly to the next screenshot at the sentence boundary. Follow the [closing sequence rules](references/storyboard-assembly.md#closing-rapid-cuts) instead of the main-story shot design rules for these two sections.

## 角色与终审红线（12-01 / 12-02 站主定调）

1. **站主只看视频成品（绝不拿剧本或半成品打扰站主）**：
   - 剧本阶段由**博客编辑与校对交接，由哈基米终审并签发文字包**，严禁停在剧本阶段等站主确认。
   - 剪辑师按本 Skill 自查分镜、画面、配音、字幕、手机预览和成片；平面设计师自查独立图片与封面（偷懒套纯模板、声画错位、字幕错漏、封面差错必须由内部拦下返修）。
   - **只有成片 MP4 + 验收回执**交付站主做最终审看与发布决策。
2. **媒体优先铁律（12-02 定调）**：观众看的是视频不是 PPT。正文镜头默认用**已核实的真实视频或实证图片**（多图按口播节奏每 **2.5–3 秒**轮换）；核准模板只用于实拍讲不清的结构化节点（比价/资格/截止/步骤），严禁连续套纯文字+吉祥物模板。详见[画面选型与视觉处理](references/content-treatment.md)。
   - **Mandatory footage for video and image models (2026-12-10 owner decision):** Every story about a video or image model must include relevant, verified footage in the body. Use an official demo, a verified clip of the model’s output, or a screen recording of it in use. Static screenshots, slides, and editorial animation do not satisfy this requirement. If footage is missing, report the gap to the CEO for sourcing before finalizing that story. See [storyboard assembly](references/storyboard-assembly.md).
   - **Narration-to-visual check:** Use aligned speech to plan visible changes, aiming for about one every three seconds. Fill in `visual_evidence` for every editorial shot and check the actual phone preview against it. See [the storyboard and preview rules](references/storyboard-assembly.md#一切镜节奏铁律).
   - **Production and maintenance are separate.** For regular daily editions after alignment, use ONLY the single canonical entry `J:/PigeonYang/yangmao-ops/tools/daily-video/daily_run.py` （全仓唯一真源，不再存在 yangmao-web 双份脚本）: **[`preflight → plan → build → preview → export [--editions auto|cn,hant|x] [--covers-dir <path>]`](references/storyboard-assembly.md#program-clock)**. Run `preflight` upstream before handoff to catch caption/manifest issues early. When official covers are not yet approved, `export` (`--editions auto`) exports CN+Hant cleanly and defers X without blocking — **never fabricate PIL placeholder covers**. Once the owner approves the cover set, run `export --editions x --covers-dir <正式封面目录>` (default `J:/PigeonYang/yangmao-assets/daily-video-assets/<day>/covers`): the tool automatically syncs and hard-verifies ALL four ratios (`cover-16x9.png`, `cover-4x3.png`, `cover-3x4.png`, `cover-9x16.png`) + `covers-manifest.txt` + a genuine `<=2MB` JPEG `YouTube-繁中/封面-YouTube.jpg` into `delivery/` and blocks export if any ratio is missing or distorted. Never mutate signed originals or write ad-hoc conversion scripts. A tool defect requires explicit owner authorization before changing the tool or refreshing `daily-tools.sha256.json`.
   - **Body animation:** Preserve fixed packaging and approved audio. After alignment and the packaging budget, use [visual direction](references/visual-direction.md) for P3–P4, [visual design](references/visual-design.md) and [motion design](references/motion-design.md) for P3–P5, then [creative review](references/creative-review.md) during P6–P7. These steps belong to the existing [storyboard workflow](references/storyboard-assembly.md#body-animation-direction).
3. **制作分工**：采集管核验与素材、博客采编台管文案与修改、生图设计师管四比例封面、视频剪辑师管剪辑导出、剪辑师按[视频自查](references/coordinator-acceptance.md)检查分镜、手机预览和成品，平面设计师自查图片与封面，CEO 负责交接。哈基米只终审文字包（含封面文字、屏显原文和平台文案），不识别或判断图片、封面、画面、分镜及成片。剪辑师**绝不私自改写或缩减定稿口播**。
4. **封面做完即停（2026-12-19 站长亲定）**：设计师交付四比例封面+YouTube 横封后停在原处等验收，站主本人在工作台该事项点验收按钮才算放行；验收通过前封面不进剪辑链，剪辑师拿不到未验收封面开工片头封面段。CEO 不再代办封面验收点击。验收通过后后续工序如常。

## 按任务路由（按需加载）

| 你要做什么 | 下一步读什么 |
| --- | --- |
| 写稿或改任何日报/封面/简介文字 | 退回[日报采编台](../yangmao-blog/SKILL.md#daily-bulletin-copy-desk)与[日报口播](../yangmao-copywriter/formats/bulletin/SKILL.md) |
| 核对选题时效、三时间、数字分轨与审稿清单 | [日报选题与审稿标准](references/editorial-review.md) |
| OpenMotion 故事板、390px 审核页、13 套核准模板复用 | [OpenMotion 故事板与模板速查](references/openmotion-shots.md) |
| 正文视觉优先级、原生布局、多图轮换与未实现边界 | [画面选型与视觉处理](references/content-treatment.md) |
| 正文镜头动画怎么写、怎么验收（连续因果动画；防「残缺感」） | [镜头演出完整性](references/motion-completeness.md)（P4–P5 写镜前必读；含节奏硬线与检查器 `scripts/scene_audit.py`） |
| 锁音、对齐、命令流、X 版 / 繁体版导出与断点续跑 | [制作命令与交付流水线](references/production.md)（续跑先看当期 `checkpoint.json`） |
| 信息卡片 JSON、自适应模板 V01–V10 与品牌素材规则 | [模板与媒体合同](references/templates.md) + [视觉资产规范](references/visual-assets.md) |
| 审看/设计新镜头与模板封装、改任何模板版式 | [模板设计子 Skill](template-design/SKILL.md)（先读其中的模板设计宪章）；12-09 起版式整改执行 [整改方案](references/remediation-plan-2026-12-09.md) |
| 生成四比例单期封面（3:4 / 4:3 / 16:9 / 9:16） | [封面规范与四比例](references/covers.md)（发给[固定生图会话](../yangmao-team/references/codex-bindings.md)用 imagegen 出图，严禁 HTML/脚本拼封面） |
| 制作咩酱独立透明动态素材 | [咩酱动态素材](../yangmao-miejiang-motion/SKILL.md) |

---

<a id="keep-audio-out-of-the-conversation"></a>
## 红线：音频严禁进入对话上下文

简体版、X 版与繁体 YouTube 版的全部音频（原始/终版配音、补录、试听片段、音效、混音及视频内音轨）**一律本地处理，严禁送入模型或聊天上下文**：
- 禁止调用 `audio()` / `emitAudio()` 或在工具参数/输出中传音频字节、Base64 或 data URL（哪怕极短片段也不行）。
- 只向本地工具传文件路径，对话里只返回路径、时长、时间戳、转写文本、哈希与响度。视觉验收看静帧；本地听不清的读音标出时间段并附本地路径交给审核人试听，**不拿 ASR 冒充人工试听**。

---

<a id="openmotion-storyboard-and-phone-review"></a>
## 固定制作基线与流程

### 1. 端到端唯一命令与工序
日常制作唯一命令行入口为 `python -X utf8 J:/PigeonYang/yangmao-ops/tools/daily-video/daily_run.py`（旧 `J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py` / `npm run video --` 已废弃，严禁混用），固定串联顺序：
`素材库/研究 → 写手成稿+配图 → 校对两栏 → 哈基米终审签发 → daily_run.py preflight（上游供稿格式门禁）→ daily_run.py prepare-episode（确定性切分 captions/caption_display 生成 episode.json，严禁手写 [:32] 硬截断）→ voice + align → daily_run.py plan → pictures.json → daily_run.py build → daily_run.py preview（390px 手机自查）→ daily_run.py export（缺封面先出简繁；正式四比例封面放行后跑 --editions x --covers-dir <封面目录> 自动整套同步 16x9/4x3/3x4/9x16 + YouTube 真 JPEG 缩略图并秒补 X 版）→ 归档并单口报 CEO SWE`

- **版本稳定点铁律（12-06 定，源于 12-05 日报 v3→v4→v5 三次切版空转终止事故）**：终审签发版即**版本冻结点**——剪辑师只在签发冻结版上开工（voice 之前必须核对版本号与文件时间戳）。签发后再改文案**不走重进剪辑**，由终审出补丁修订版并重新签发新版本号；此时已产出的 voice/align 全部作废，剪辑师从冻结点重跑。CEO 分发制作稿时必须在派单里写死版本号；剪辑师发现制作稿版本与派单不符或被原地覆盖，**立即停工上报**，不用旧版也不用被污染版。

- 常规每期目标 **105–135 秒**（长文改编可更长），**1920×1080 / 16:9 / 30 fps**。
- **锁音先行**：先跑完 `voice`（本地 CosyVoice 3 + Serena 参考音、自然温和中文、每组 3 句、**1.05x** 语速）并经 `align` 锁定最终音轨时钟，再据此派生字幕、切镜、高亮与音效；纯画面微调保留原录音，严禁绕过顺序逐镜 TTS 或二次变速。
- **OpenMotion 五步闭环与 390px 审核细则**：详见[OpenMotion 故事板与模板速查](references/openmotion-shots.md)。
- **逐镜抽帧自检唯一入口（2026-12-29 工具链加固）**：装配完成后如需逐镜核对真实画面，使用 `python -X utf8 J:/PigeonYang/yangmao-ops/tools/daily-video/daily_run.py sample-shots --project <已装配工程目录> --output <拼图输出目录> [--workers 2]`。该命令只读工程，读取 `guide.json`/`timeline.json` 与工程 `data-fps`，按整数帧号调用渲染器并在拼图上标注真实秒数与帧号。**禁止手写临时脚本直调 `render-edition.mjs` 拼帧号，必须走 `sample-shots`**；`render-edition.mjs` 只接受非负整数帧区间，小数秒、负数、`start>=stop` 或 spans 数量不等于 workers 都会拒绝退出。

### 2. 品牌视觉、字幕与数字铁律
- **统一节目名与封装**：所有对外文本和口播统一称 **羊毛团日报**。开屏、摘要与两段黄黑纸带转场沿用 [r18 核准模板](../../video/templates/daily-accepted-v1/README.md)，片尾固定用 **8.6 秒 `咩酱帮你找`**；角色统一使用**保守版咩酱**（[通用表情](../../brand/miejiang/approved/conservative-stickers-v1/README.md) · [专用动作](../../brand/miejiang/drafts/conservative-template-poses-v1/README.md)），终端标题栏右上角使用[新 VI 羊头](../../brand/identity-v1/logos/symbol.svg)。
- **三层文案与方案 B 数字铁律**：
  - **口播稿**：自然口语，金额/倍数/日期写中文口语字（如 `四块九美元`、`零点一八倍`），供配音直接读准。
  - **画面内文案（字幕 `caption_display`、画面卡片、封面、标题、简介）**：**必须一律使用阿拉伯数字与紧凑单位**（如 `$4.90`、`0.18x`、`12/10`；`七折/八五折` 惯例可留）。
  - **字幕无句末标点**：移除显示字幕与 SRT 中的中英文逗号、句号、问号、叹号、冒号、分号、顿号、引号、括号、省略号与装饰破折号（保留小数点、斜杠、百分号、域名与型号，如 `9.99美元/月`、`60%`、`ymtuan.live`、`Qwen4-Max`）；白字黑底随字宽居中贴底，不铺通栏黑条。
- **媒体页纯净**：纯媒体镜头仅展示图片/视频 + 字幕（保留小标题栏），不叠栏目头、侧栏或多余正文；图片用复古手撕纸框、视频用手绘播放器框。
- **版式法则（2026-12-09 站长定案）**：OpenMotion 模板就是纯 HTML+CSS+GSAP，帧即网页截图；一切版式必须由模板 DOM/CSS 结构表达，运行期量坐标改 HTML 的补丁路线永久废除；确定性计算只在输入侧烘焙。全文见 [分镜装配正本·四之二](references/storyboard-assembly.md)。
### 3. 交付物与回写边界
- **Archive and notification (owner decision, 2026-12-14):** The editor personally archives and verifies each completed edition. Keep the media in the delivery directory and record its location with the versioned archive. Notify only the CEO after completion. Do not hand off archiving or send completion notices to any other teammate. Record human approval and manual publication when the owner confirms them.
- **完整常规期三版交付**：简体标准版 MP4 + [X 版](references/production.md#daily-x-version-and-delivery-folder)（片头加 0.7 秒独立静音封面段，随后接完整标准版）+ [繁体 YouTube 版](references/production.md#traditional-chinese-youtube-edition--mechanical-clone-of-the-zh-cn-master)（2026-12-07 站长定案：繁体版是简体成品工程的机械克隆，共用配音与时间轴，只做文字字形转换，严禁独立重制）+ 四比例封面 + 根目录 [Publisher 清单](references/production.md#publisher-import) + 分平台独立标题与**零外链**简介（如 `随帖-X.txt`、`简介-B站.txt`），以及写入 `platforms.bilibili.pinned_comment` 的 `B站置顶评论-章节导读.txt`。
- **证据与回写**：从本地 SQLite 资料库 `edition YYYY-MM-DD` / `show <ID>` 取证，按[优惠价值标准](../../docs/operations/2026-11-17-offer-value-standard.md)填 `value` 并在 `REVIEW.md` 附「优惠价值检查」；成片交付后向[本地资讯资料库](../../docs/operations/material-library.md)回写 `daily_render` 实际采用记录。
- **权限红线**：产出保持 `pending_review` 本地交付，由站主发布；本 Skill 不授予上传、发布、部署、定时或开启商城支付的权限。
