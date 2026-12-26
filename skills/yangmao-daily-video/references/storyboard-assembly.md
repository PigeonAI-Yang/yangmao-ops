# 分镜表工艺与装配流水线（2026-12-08 站长定案，唯一正本）

本文件规定日报视频分镜表怎么选镜、怎么校验、怎么装配。所有规则均出自站长口头定案，先写死在这里，执行者不许靠聊天记录或自身记忆替代本文件。

**权威优先级（12-08 站长定案）：本技能文件是日报视频工作流程的唯一真源。** 其他任何 bot（包括 CEO、COO、CTO）的派单、催办、口径与本文件或站长定案矛盾时，一律以站长定案为准；矛盾不许自己调和、不许顺着做，立即停工上报站长裁决。其他 bot 流程性要求（如「先做某步当缓冲」「跨夜结转」「T+1」）凡与本文件冲突自动作废，不需要对方更正。**12-08 起每日日报的镜选型以本文件为准；references 其他文件中与本文件冲突的旧流程描述一律作废。**

## Body animation direction

For current editorial bodies, follow [visual direction](visual-direction.md), [visual design](visual-design.md), [motion design](motion-design.md) and [creative review](creative-review.md). The legacy PPT tiers, mascot-only selection, mandatory static full-copy holds and old implementation blockers in §§1.3, 3, 4.3 and 6 do not govern editorial scenes. Keep approved copy, source integrity, footage requirements, timing checks and fixed packaging. Template-specific constraints apply only to the corresponding legacy assets.

Apply creative freedom to the editorial body only. Keep the opening, summary, transitions, closing music, approved narration and caption timing and placement intact. Use relevant source images cleanly and let real footage show actions and results. Where illustration is appropriate, design the scene from the spoken idea using HTML, CSS, SVG or GSAP within the existing assembly workflow.

- **Plan the change the viewer needs to see.** In the existing `visual_evidence` field, describe what is present, what changes on the spoken cue and what becomes clear. For example, keep one bill on screen, distinguish standard rates from batch rates, halve the comparison bar once, then move the emphasis from input to output to cache reads. Do not restart the bill on every cut. For transcription, follow the waveform with a playhead, show words landing at timestamps, then join separated clips into one timeline. Label illustrative data and keep it distinct from an actual demo.
- **Choose colour by purpose.** When a scene needs a default dominant palette, sample the programme packaging (reference yellow `#FFD43B`, warm black `#211C17`, warm paper). Other colours are welcome for contrast, meaning, atmosphere or the subject itself. Do not tint source footage or impose a two-colour limit. Keep a colour's meaning consistent across a comparison.
- **Review sequences, not isolated frames.** Scan consecutive frames across each story and across the episode, then play the encoded phone preview at normal speed. Hide the words mentally: if the same button, icon-and-heading split, gauge or warning symbol keeps returning, changing labels, swapping sides or recolouring it is insufficient. Replace redundant shots with a different view of the subject, a meaningful state change or real evidence. Keep continuity when the viewer is following one object.
- **Refine at phone size.** Check reading order, type scale, line breaks, number and unit grouping, alignment, margins and caption clearance. Inspect motion between keyframes for repeated entrances, abrupt resets, weak contrast and whether the result remains visible long enough to read. Revise the affected source scene and replay the span before the existing full preview check.

The 2026-12-12 edition improved variety, but the owner still found repeated shots, underdeveloped animation and imprecise layout. Reuse the reasoning above. Its illustrations and layouts are examples, not a template library or a finished quality benchmark.

## Closing rapid cuts

From 2026-12-15, place 免费实用工具精选 first and 社区资讯与福利速览 second, between the core AI stories and the fixed outro. Count each section separately: at least five items each, ten or more in total.

- Before recording, match each complete approved sentence to one original screenshot path in 画面素材清单.md. Inspect each full image first. Report missing, unusable or mismatched images to the CEO; do not search externally or substitute a text card. Flag incomplete or overly long sentences for editorial correction before recording.
- After alignment, use one timed shot per item. Show the screenshot throughout the sentence, then cut straight to the next screenshot. A subtitle line break is not a shot boundary. Keep the normal subtitle position. Skip complex storyboards, template rotation, extra transitions and the main-story three-second subdivision rule for these two sections.
- For the 2026-12-14 daily-v4 recut, the owner approved all 13 closing items without a per-image time limit. Use the full aligned sentence and one distinct screenshot per item; keep normal duration checks on the five main stories. Watch the sequence at phone size to verify every image matches the sentence through its last word.

## 一、切镜节奏铁律

- Aim for a meaningful change about every three seconds. A continuous animation can span multiple timed shots without a hard cut. Preserve the existing duration limits, carry state between beats and describe each new visible result in `visual_evidence`.
- 实测对照（12-07 教训）：一版成片正文 36 镜平均 10.4 秒/镜、最短 4.4 秒，全片零镜符合节奏，被站长当场判定不合格——这个错误不许再出现。
- 镜头内部若有多张实证图，按口播句位每 2.5–3 秒轮换（沿用 content-treatment 原文规则）。
- **Count visible editorial changes in the body.** Start with the aligned narration. Each `editorial-body` shot must declare `visual_evidence` in `timeline.json`: name the exact screen element, action, output or fact the viewer should see during that cue. When a story explains a process, show the relevant action or result as it is spoken. A shot ID change, a decorative zoom, an arrow, or a new subtitle does not count on its own.
- **Enforce holds at the formal entry point.** `openmotion_daily_gate.py` applies the [closing sentence exception](#program-clock) and otherwise rejects any single still or consecutive shots with the same still bytes (including renamed copies), and consecutive animation shots with the same content, when the hold exceeds 4.5 seconds. Use a different relevant image, a separately prepared crop that reveals a readable detail, or an animation state that explains the next point. A longer continuous recording goes in one video composition; identify what changes and when in `visual_evidence`, and check playback against the narration. If a step has no evidence, report which step is missing. Use a clearly identifiable illustration only when it can honestly explain that step; it cannot stand in for proof that an action occurred.
- **Review the actual phone encode.** The formal preview writes a sibling `.review.html` with shot IDs, timestamps, aligned narration, intended visual evidence and frames extracted from the MP4. Check the match and readability at phone size. Play continuous footage around the narrated steps to verify that the action really happens on cue. The storyboard check detects repeats; it cannot tell whether a crop or clip communicates the intended fact. Keep the fixed packaging and subtitle layout in their existing positions.

## 一之二、顺序铁律：配音先行，分镜定稿只能在对齐之后（12-08 站长定案）

1. **先配音，后分镜定稿。** TTS 合成 + GPU 对齐产出句级时间戳，是整条产线唯一时间权威；在它出来之前，分镜表只许是结构草稿（每条新闻选什么模板配什么图可以先排），**不存在「完成」「送签」「装配」任何后续状态**。
2. **包装先开账，正文有时间池。** 定稿分镜前先把固定包装时长开出来：片头动画、摘要卡、各纸带转场、片尾，剩下的才是正文可用时间池。分镜设计面对的是这个池子——每段口播在池子里占多少秒，就拆多少镜，不许不考虑节目总时长闷头排。
<a id="program-clock"></a>

### Program clock and closing cuts (P2.5–P5)

1. **P2.5 — Use the assembler's clock.** Regular daily production uses `python -X utf8 J:/PigeonYang/yangmao-ops/tools/daily-video/daily_run.py STAGE --date YYYY-MM-DD --revision daily-vN --approved SHA_PREFIX --cut cutNN`. Use the signed script hash and a new cut. The aligned voice plan must declare `closing_sections: ["tools", "community"]`. The program generates the budget, binds it to the alignment, and preserves the fixed opening, summary, transitions, sounds and outro.
2. **P3 — Read program frames.** Use `editorial_spans` for the allowed half-open intervals `[first, stop)` and `caption_frames` for internal cuts. Never use raw narration seconds, yesterday's timestamps or a guessed offset. The preceding story ends at the transition start; the next picture starts at the hidden cut. Leave the intervening frames to the packaging. Do not fill them with a bridge shot. Record each shot's start, end and duration from its frame boundaries at 30 fps, plus its needle, template, source, rationale and visual evidence. Incomplete timings are drafts.
3. **P3–P4 — Apply the correct hold rule.** Aim for 2.5–4 seconds per main beat; split holds over 4.5 seconds into meaningful visual changes. After the main stories and before the outro, show free tools then community news and benefits, at least five items each. Keep section introductions separate. For each item, use the exact `closing_sentence` and its numbered original screenshot from `画面素材清单.md` for the entire span. Cut immediately to the next sentence. Only these item shots are exempt from the 4.5-second limit. Do not split them, reuse a still across adjacent items or add extra scenes.
4. **P5 — Fail before replacing the project.** The assembler recomputes the schedule and checks paragraph order, continuous frame coverage within spans, closing text, image paths and repeated content. Fix the first mismatch in the input and reassemble. Never downgrade a rejection to a warning, change packaging to accommodate the board or patch the generated project. Check the actual phone preview for framing and legibility.

#### Regular daily commands

- `plan` creates a new folder under the episode revision at `fixed/cutNN/daily-vN/`. Read `guide.json` for the actual spoken lines, signed text pairs and allowed sources. Edit only `pictures.json`. For a main picture use `{"source":"exact path from this story","crop":[0.5,0.5,1]}` or `{"line":1,"focus":"signed phrase","hant":"signed Traditional phrase"}` (one-based row). For closing items only the crop is editable: normalized center x, center y, visible width fraction. Every listed main story needs its source and every signed main row needs a text beat. Missing footage or evidence goes to the CEO; do not substitute a still for required video.
- `build` generates the board and both projects. The aligned plan supplies summary entries and display captions. For older handoffs, transfer the approved `entries`, `caption_display` and full `approved_sha256` as data in `presentation.json` in the cut folder. Never invent a new summary, time or subtitle. The program rejects extra picture fields. Fix only the affected visual choices; use a fresh cut after assembly.
- `preview --review 'actual storyboard review reference'` runs the GPU renderer after storyboard self-review. Inspect both encoded phone videos and their review sheets. Before export, place the verified 1920×1080 cover at `delivery/cover-16x9.png` inside the cut folder.
- `export --review 'actual phone review reference'` checks both previews before rendering the two masters and the X version. Check all three flash logs and continue with P8 distribution validation and self-archive. Only notify the CEO. The owner publishes manually. Rerun the same stage to reuse complete matching outputs. Never edit a receipt; incomplete renders require a fresh cut.
- **Maintenance only:** If a protected input changes, stop and report the filename. Do not refresh the digest list during production. Obtain separate owner authorization, inspect the actual differences, run targeted tests including the failed case, and update the protected baseline only for the reviewed changes. This is a workflow check, not an operating-system permission boundary.

## 一之三、屏显完整文案层（2026-12-09 站长定案，覆盖此前一切相反做法）

**画面文字与口播稿是两个并列的信息层，谁也不许当谁的复读机。**

1. **口播稿是浓缩提炼**：它信息密度高但细节必然残缺——站长原话逻辑：一件事要用嘴讲清楚得十几二十分钟，口播只负责让观众知道「有这么个事」并听懂梗概。
2. Use approved screen copy for details that pictures alone cannot communicate. Distribute it across aligned beats without changing its meaning. Reading time does not justify a static hold beyond the existing limits.
3. **完整文案的唯一来源是签发稿 `screen-captions.txt` 的原文行，一字不压。** 剪辑师不创造、不概括、不压缩文案；口播稿只负责定时间轴与分镜边界，绝不反向决定屏上写什么字。若签发稿的屏显文案本身仍是浓缩碎片，那是**上游供稿缺口**，当场报 CEO 协调写手补齐完整文案后重新签发——不许自己现编补齐，也不许拿碎片硬上屏。
4. **载体三档优先级**：演示视频 > 真正能帮观众看懂这件事的图 > 完整文案。用图必须答得出「这张图帮观众理解了什么」，答不上就是贴墙纸，不许用；图不够是真缺口，当场报 CEO 协调采集，不拿文字卡或墙纸图糊弄。
   - **Required footage:** For each video or image model story, record the footage source, usable time range, and matching narration cue in the storyboard. Footage must show the model’s output or operation. If no verified footage is available, mark the story as missing footage and report it for sourcing; still images and editorial animation are not substitutes. This applies to the body and does not change the fixed show packaging.
5. **文字密度压模板一头，不是模板压文字**：完整文案装不下时，扩槽位行数或升 ppt-text 模板，绝不反过来压文案迁就模板。
6. **beat 亮行的定位是「阅读光标」，不是逐条揭示**：完整文案整屏一直在，亮行只随 beat 推进引导阅读进度——这与 12-08 定案的递进式画面变化兼容（亮行移动本身保证每 2.5–4 秒画面有变化）。

## 二、逐镜选型是剪辑师的创作职责，禁止批量套板

分镜表必须**一镜一镜手工做**，每镜写清楚四件事：

1. **这镜讲什么**：对应口播哪一句（needle 引文），要传达给观众的核心信息；
2. **Evidence:** Identify what the viewer can verify in the source. Show relevant images cleanly; use footage for actions. When explanation is needed, plan an original scene.
3. **Direction:** Explain why the chosen subject, viewpoint and action clarify this cue. Record the supported composition type and the visible change, not a stock template choice.
4. **素材目检**：用图前逐张 view_image 看过，知道图里有什么、念到什么数字时画面能对得上。

禁止项（站长原话口径）：
- 禁止批量套板糊弄——「你到底有没有理解你每个镜头要做什么？」没理解就不许进装配；
- 禁止给无图镜凑数填一张文不对题的图——「有什么图放什么图」，缺图当场报缺口给 CEO 协调采集，不拿图硬凑；
- Use the supported editorial composition for custom animation. Do not substitute a generic text card or an unrelated image for evidence.

## 3. Legacy template catalogue (historical reference only)

### PPT 三档图文模板（有图镜）

| 档位 | 适用 | 图文关系 |
| --- | --- | --- |
| miejiang-ppt-big | 图/视频本身是主角 | 图最大占住第一优先级，剩余空间给文字，文字最少 |
| miejiang-ppt-mid | 图文并重 | 图与文字各半 |
| miejiang-ppt-text | 文字是主角、图是添头 | 大段文字（如原文摘要段落），图辅助 |

PPT 三模板**必须带图**，无图镜一律不进这三档。

### 无图镜：注册库咩酱模板

无图镜从注册库选（各带动画与装饰，不是裸文字卡）：miejiang-choice（双路径建议）/ miejiang-claim（领取步骤）/ miejiang-deadline（截止换算）/ miejiang-eligibility（资格检查）/ miejiang-factcheck（数字对账）/ miejiang-product-update（产品更新）/ miejiang-quota（额度重置）/ miejiang-receipt（账单拆解）/ miejiang-tool-call（工具调用演示）/ sketch-explainer-review（术语拆解）。**每个快讯/社区条目按其内容语义挑款，严禁连续同模板超 2 镜。**

### 带图注册模板

当「一张截图本身就是证据主角」且不需要 PPT 标题区时可用：miejiang-evidence（图+结论标题，16:10）/ miejiang-community（社区帖引述，4:5）/ miejiang-compare（对比大数字+图，16:10）。

## 4. Visual constraints

Items 1–4 describe legacy image-and-text templates only. Do not add a kicker, title panel or wrapping copy to a clean source image. Items 5–6 remain applicable to editorial work.

1. **图为主**：图多大位置先占住第一优先级，剩下空间才给文字；图片零裁切，**外框样式跟着图片尺寸走**（框随图走，fitter 读图源像素按 data-fit-box 等比贴合），环绕式排布——横图占上/侧后，剩余空间全部给文字；
2. **黄标（kicker）钉死不动**：它在模板上的位置是固定的，标题文字对齐它，**绝不允许反过来让黄标去对齐标题**；黄标内文字不许换行，装不下只许缩小字号；
3. **来源小字**：钉在图片正下方居中对齐，宽度不超过图片宽度，超出用省略号截断，不许到处乱飞；
4. **标题字号自适应**：文字超宽自动缩字号；
5. **红框 highlight 永久废除**（2026-12-07 废令）：任何证据框选都不再做，模板里残留 .highlight 元素一律隐藏；
6. **纯文字裸卡永久否决**：两行字往画面一扔、零装饰的排版，站长从未批准过，出现即返工。

## 四之二、版式法则：全部版式必须由模板 HTML/CSS 结构表达，禁止一切运行期补丁（2026-12-09 站长揭破定案）

**OpenMotion 模板就是纯 HTML + CSS + GSAP：成片每一帧本质上是无头 Chromium 对一个 1920×1080 网页的截图。** 画面里每个元素的位置、对齐、间距、字号、字重、颜色没有任何一个是「视频技术」问题，全部是普通前端排版。由此推出三条法律：

1. **任何版式要素——出处小字位置、黄标与标题的对齐关系、图文环绕、元素间距、字号字色——必须用模板的 DOM 结构与 CSS 表达，先把模板做对。** 模板渲染出来是什么样，填充后、装配后、成片里就是什么样，填充内容之前就可以验收模板。正确示例：出处小字作为块级元素放进图片的浮动容器内部（容器天生收缩贴合图宽），居中、宽随容器、超宽省略号，全部由文档流决定，它**没有「默认位置」**，也就不存在「跑偏」。黄标与标题同行对齐是 flex 布局一行 CSS 的事；横图占右上、文字环绕是 float+margin 的事；图文间距是 margin 数值的事。
2. **「渲染后开浏览器量坐标、再用正则改写 HTML」这条路线（refit_images.py 的全部 meta/kicker/标题对齐改写逻辑）永久废除。** 它和已废的红框 highlight 是同一类思路：链路上正则匹配、浏览器实测、进程完整性任何一环断掉，页面就以模板里从未修正过的默认姿态示人——这正是 12-09 出处小字反复出现在左下角的根因。凡是「需要量完再改」的需求，证明的都是模板结构没设计对，唯一出路是回去改模板，不许在管线里补。
3. **确定性计算只允许发生在输入侧，在填充时完成并直接烘焙进 HTML。** 图片尺寸读文件像素按 data-fit-box 等比算宽高（fit-box 既有机制，正确保留）；字号阶梯自适应用 Pillow 加载字体文件逐字量宽、按断行规则与已知行高纯算行数总高选档。同一输入算一万次同一结果，不需要浏览器。验证阶段只核对烘焙结果，不重写。

**连带三条执行规则：**

- **验证全量化，不靠抽样运气。** 模板改完先用刁难卡型在模板层出验证帧（最宽的图/最窄的图/最长的文/最短的文/最多 bullet/最长标题/最长黄标），站长过目点头才许进生产。装配后每张卡过几何断言机器检查：小字中心与图片中心水平偏差为零、黄标坐标逐卡一致、字号字重落统一档、图文间距不小于下限；关键卡型再抽帧人眼复核。任何一项不过，不出装配间。
- **如实声明行为性质。** 每一步报告必须讲清改的是「模板结构」还是别的什么；「补丁」这个词一旦出现在自己的方案里，就是停工改设计的信号——站长原话：补丁这个词再出现可以直接叫停。
- **事故根因存档（12-09）**：出处小字「跟图居中」三天修不好，根因是模板里它的位置从来没动过（钉死左下角），所谓修复全是在装配管线里开 Chromium 实测坐标、正则改写 span 的补丁；抽查通过的三张样帧与实际交付的一百多张卡不是同一批验证对象。教训两条：版式问题回模板解决；验证对象必须就是交付对象本身。

## 四之三、三档模板几何与字号档位（2026-12-09 站长定案，v10 验证帧过目认可）

**图太小是原罪，信息密集图必须大到内容可读。** 几何参数全部钉死在模板 data-fit-adaptive 里，分镜师不需要记数值，只需要记选型后果：

| 档位 | 宽图框 (WxH) | 中方图框 | 竖图框 | 后果 |
| --- | --- | --- | --- | --- |
| ppt-big | 1694x620 | 同宽 | 同高 | 16:9 截图实占约 1100-1250px 宽，图是绝对主角 |
| ppt-mid | 1200x560 | 680x600 | 500x560 | 宽图占约 1130px，文字列收窄到约 500px，靠 beat 接力摊文案 |
| ppt-text | 1300x600 | 740x620 | 500x620 | 图仍大，文字列约 400-500px，只适合低文案量 beat |

- **字号档位只缩不放大：38 / 32 / 26，26px 是底线**（站长 12-09 亲裁）。装不进 26px 的内容**拒装**，出路只有拆镜接力（密文案拆到多镜）或换档，不存在继续缩到 22px 的第五档。
- **标题永不省略号**（站长 12-09 原话：标题哪有省略的道理）。装不下时 Pillow 字宽测量确定性缩字号（下限 36px）；36px 还装不下直接拒装，逼分镜精简标题或换模板。出处小字是全片唯一允许省略号的元素。
- 图右边距窄（约 70px）是图优先几何的直接代价，站长已在 v10 帧过目知悉，不算缺陷。

## 四之四、密集信息图与 zoom-in 放大机制（2026-12-09 站长定案方向落地）

**1080p 硬边界**：1920px 宽的密集表格/榜单截图即使放到最大图框也只有原始尺寸的约 65%，表格小字物理上读不清。静态放大到此为止，再往上的可读性只能靠相机推近。

- 三个 PPT 模板都内置 zoom-layer 放大机制：分镜表在 content.json 的 `moves` 数组声明 `{"type":"zoom-in","at":秒,"hold":秒,"scale":1.5-3.0,"region":[x,y,w,h],"media":"shot.html:screenshot"}`，region 为归一化坐标（x,y 左上角，w,h 宽高占比）。fitter 输入侧校验（scale 1.5-3.0、zoom 后有效宽度 ≥960px、时间不撞车）并烘焙进 HTML，运行时脚本只读图框真实尺寸做居中缩放，零运行期几何发明。
- **镜头语法：先全景一拍建立构图（约 1 秒），再推入声明区域**；hold 结束自动回全景。密集榜单/表格图的 region 必须选信息承载区（表头+前几行、关键数字格），分镜表写明「推近后观众读到什么」。
- **可读性闸门**：fitter fit_log 记录每张图的 display_ratio（烘焙宽/源图宽）；display_ratio < 0.65 的图若分镜表没有配 zoom-in move，装配层按欠规划处理——要么补 move，要么接受该图只做氛围锚点并降级模板选型理由里写明。分镜师做 P3 时逐张图核对这条。
- 已知局限：静态全景帧里密集小字仍然读不清，这是有意取舍（全景只负责构图，可读性由推近拍承担）；验证帧 T2 呈审 v10 已含 AA 榜单实拍两姿势，站长过目。

## 五、结构化校验与装配（机器说了算）

- For regular editions the [fixed production command](#program-clock) generates the storyboard and calls the assembler. The storyboard is output, never a hand-authored input.
- **分镜表不填绝对时间戳**：时间戳在装配时由 needle（口播锚句）从 timings.json 派生，口播时钟是唯一时间权威（无音频前出带时码分镜表本身就是错误信号）；
- 校验必须在输入阶段拒绝：模板名不在注册白名单、槽位字段不属于该模板、needle 在口播段落里找不到、素材文件不存在、PPT 模板无图、咩酱无图模板挂图、文字超 cap_hard 硬容量、黄标标题溢出比超 2.0、来源小字坠入字幕区（y > 940px）、**Main beat over 4.5 seconds** (see [closing sentence exception](#program-clock))——任何一条不过就拒绝装配，禁止手工 patching 绕过；
- **屏显文案机器校验（12-09 站长定案，已实现）**：`J:/PigeonYang/yangmao-ops/tools/daily-video/screen_copy_gate.py` + 装配器阶段 1 调用——分镜表每镜的屏显文字必须逐行是签发稿 `screen-captions.txt` 原文行（或同行连续 `｜` 单元拼接）的组成部分，一字不压，压缩/改写/自创词组即拒装；被分镜引用的新闻块其细节行单元必须在全片屏显完整覆盖，整条漏掉=压缩拒装；kicker/sourceLine 为结构性字段豁免逐字校验。回归测试 `test_screen_copy_gate.py` 9 用例（含 12-08 压缩版 114 处全拒回归），改校验逻辑后必须重跑。文案超模板 cap_hard 时的唯一出路是升档模板或扩槽位行数（一之三第 5 条），压缩文案这条路在机器层面不存在；
- **标题孤字掉行防线（哈基米 12-09 终验经验，已实现）**：ppt 模板标题加权宽度（CJK=2 拉丁=1）上限 20（约 10 汉字）——6.4em 标题在 780px 栏一行仅约 7.6 汉字，超宽必折行甚至孤字掉行，装配器输入阶段拒装，出路是精简文案或升档；
- **纸带入点钳制（哈基米 12-09 终验经验，已实现）**：正文镜头尾必须卡死在纸带入点，否则纸带半透明期提前漏出下一镜画面（12-08 r2 曾提前 1 秒闪出社区首镜）；装配器逐镜钳制 `b=min(b, 纸带 start)`，镜头起点落入纸带窗口直接报错停下；
- 恶意输入测试（bad case）作为校验器的回归测试，改动校验逻辑后必须重跑确认拦得住；
- 装配产物渲染前抽关键帧逐镜目检（不止看首尾），确认通过才全片渲染。

## 生产顺序与声明纪律（2026-12-08 站长定案 · 最高执行优先级）

### 声明纪律（每一条都是硬要求，不是形式）

1. **每一步动手之前**，先在工作对话里声明：「现在执行 **P几·步骤名**，依据：技能文件 <文件名> <小节名>」。要干的事在技能文件里**找不到对应步骤的，不许动手**——连声明都写不出来的动作就是违规动作，那一刻就是停工上报点。
2. **每一步完成之后**，声明：「**P几 完成**，产出：…，证据：…」。
3. **完成声明必须带证据，无证据不算完成**：画面相关步骤附渲染帧/审核帧路径，分镜步骤附逐镜选型表，配音对齐步骤附时长与对齐键值。只说「做完了」三个字一律视为没做。
4. 声明引用步骤必须带编号+小节名，空喊「按流程」等于没声明。

### 步骤编号与完成标准

| 编号 | 步骤 | 依据文档 | 输入 | 产出与完成证据 |
| --- | --- | --- | --- | --- |
| P1 | 锁定签发冻结稿 | SKILL.md 版本稳定点铁律 | 哈基米签发目录与版本号 | 实读 script.sha256 前 16 位 + 文件时间戳核对声明 |
| P2 | 配音与对齐（GPU） | production.md §3 锁音先行 | 冻结稿 | master.wav 时长 + timings.json 键一致性核验值 |
| P2.5 | Fixed packaging | [Program clock](#program-clock) | Aligned narration and master | `packaging-budget.json`: windows, editorial_spans, caption_frames, close and duration |
| P3 | Visual direction and timed storyboard | [Direction](visual-direction.md) | Aligned narration, inspected sources, P2.5 budget | Story intent and shot rationale, start/end, duration, needle, composition, source and `visual_evidence`; aim for 2.5–4 s per beat |
| P4 | Editorial self-review | [Direction](visual-direction.md) | P3 plan | Check evidence, continuity and repeated visual approaches in the existing storyboard review |
| P5 | Scene design and assembly | [Visual design](visual-design.md), [motion design](motion-design.md), production.md | Reviewed storyboard and frozen hash | Assemble through the existing entry point; retain successful logs and timeline.json |
| P6 | Frame review | [Creative review](creative-review.md) | P5 project | Inspect at least one frame per shot, record frame paths and review the ordered contact sheet for repetition and layout |
| P7 | 390px phone review | openmotion-shots.md §3 and [creative review](creative-review.md) | P6 reviewed cut | Review actual playback and transitions, correct weak scenes and record the final verdict on the review page |
| P8 | 终验与交付 | SKILL.md 交付物节 | P7 包 | 剪辑师成片自查回执 + 交付清单 |

返修只退回受影响步骤重跑（例：画面问题回 P3/P5，不重跑 P2 配音），但每一步重新执行时声明纪律照旧。

## 6. Historical implementation notes (2026-12-08; not current production gates)

- assemble_daily.py 尚缺正文镜长硬闸门与子镜 beat 拆分：实现路径=装配器读到 start_times 后把每镜窗口按 captions 子句边界切成 2.5–4 秒 beat，同句 beat 共享模板与素材、注入递进式镜内变化（图推近/行提亮），任一站外 beat（跨句或超 4.5 秒）拒装——未实现前不得装配正式日报；
- assemble_daily.py 的模板白名单目前只含 PPT 三模板，咩酱注册模板的双轨校验+多层挂载分支尚未实现——在补齐前，无图镜走咩酱模板这条规则在装配层还没有机器保障，**补齐前不得开工装配正式日报**；
- 咩酱多层模板（如 choice = terminal 层 + body 层）的挂载层序须按各模板 index.html 中 data-composition-id 出现顺序，每层命名 `<shotid>-<compid>`、data-duration 钳到镜头长度。


## 五之二、装配后渲染输入锁（T5，2026-12-10 落地）

装配是版式与内容的唯一写入点，渲染器只许读。**装配完成的瞬间全部渲染输入被 sha256 封存**（`integrity-manifest.json`，覆盖 html/srt/css/json），`render-edition.mjs` 在抓任何一帧之前先跑 `verify_render_input.py` 复 hash——任何字节漂移（含新增未申报文件）即拒渲退出码 2，出路只有回装配器重来。这条锁替代一切「渲染前手工看一眼」的自觉，12-09 事故（装配后又有 refit 改写 composition）在机器层面不可能再发生。二进制资产（wav/png/mp4）不在封存范围：事故类别是文本构件被改写，二进制由装配器一次性落盘不经文本工具。

## 四之五、12-10 站长裁决补遗（垂直居中否决 / 占位糊弄否决 / zoom 编排修正）

1. **正文文字块永不垂直居中**：文案区顶流对齐左上，稀疏文案留白在下方。垂直居中于 12-10 被站长点名否决（「几个字浮在中间」是糊弄观感），实现该行为的 measure-then-rewrite 代码已从 text_autofit.py/template_fitter.py 物理删除。
2. **measure-then-rewrite 即补丁，无例外**：任何「先渲染/量尺寸再回写 HTML」的实现都是补丁路线——无论它叫 refit、bake 还是烘焙，无论发生在 fitter 还是独立工具。唯一合法路径：版式住在模板 HTML/CSS 结构里 + 纯静态确定性输入计算（Pillow 量字宽、读图片素尺寸这类不依赖渲染结果的计算合法）。备份 .bak 文件也属补丁考古垃圾，一律不留。
3. **占位图/稀疏文案糊弄永久否决**：实验帧和刁难验证也必须图文匹配、文案完整——站长看帧看的是「这一幕能不能播」，不是「布局对不对」。图不配文、两个字配一张无关小图，帧即废。
4. **zoom-in 编排时间轴绑定（已修模板源码）**：编排补间必须落在本组合自己的时间轴上（`layer.closest('[data-composition-id]')` 查键），严禁取 `Object.keys(window.__timelines)[0]`——生产工程十几条组合并存，首键是谁纯靠注册顺序运气，补间会挂到别的镜头时间轴上。探针验证须用 `fallbackToBridgeAndTimelines: true` 全时间轴 seek。
5. **标题缩字号保真系数 1.04**：浏览器 900 字重合成渲染比 Pillow 量宽约 1.6%（12-10 f5 实测 scrollWidth 超 clientWidth 19px），fitter 缩字号预算乘 1.04 安全系数据实留边。
