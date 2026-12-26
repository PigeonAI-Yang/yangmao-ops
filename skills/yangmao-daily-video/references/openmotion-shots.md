# OpenMotion 故事板、手机审核与核准模板速查

配合 [yangmao-daily-video](../SKILL.md) 使用。设计新镜头或核验新模板封装时，另行加载[模板设计子 Skill](../template-design/SKILL.md)。视觉规划先对照[核准视觉目录](../../../video/templates/daily-openmotion-v1/APPROVED-CATALOG.md)与[爆款与封面六问](../../yangmao-blog/story-and-cover.md)。

## 1. 单期 OpenMotion 五步闭环

按顺序对每个语言版本执行：
1. 锁定当期经内部评审放行的口播、画面文案与已核实素材。
2. 录制本地配音并对该语言终版音轨完成字幕对齐。
3. 用上期已验收的 **episode builder 模板**生成工程（见下方「工程生成铁律」），保留咩酱开屏、摘要、核准栏目边界的纸带转场与纸声、以及 8.6 秒咩酱片尾；用[共用日报入口](production.md#openmotion-packaging-clock)统一音/字/画时钟、生成手机预览与导出。
4. 在 **390px 审核页**逐项核对开屏、摘要、每处转场与片尾的时间点，核听「欢迎收看羊毛团日报 / 以下是今天的主要内容」与纸带转场停顿，再逐镜核对正文。
5. 导出 MP4 后**重新打开成片**，在同一批时间点复核画面、声音与片尾品牌帧，把结果写入交接记录。

## 1.5 工程生成铁律（12-05 站长指示 · builder 模板制）

**日报及同形式视频的 OpenMotion 工程一律由 episode builder 模板生成，严禁在 OpenMotion Studio 里手工拼装工程直接导出。** 站长 2026-12-05 明确指示：以上一期验收通过的 builder 为后续同形式视频的固定模板。

- **当前指定模板**：`G:/Yangmao-Media/video/2026-12-04-daily/daily-v8/`（2026-12-04 日报，经 CEO 复审验收、正式导出交付）。复制其 `build.py`、`visuals.py`、`prepare.py`、`page_builder.py`、`stage.py`、`make-review.py`、`assemble-delivery.py` 到新期媒体工作区（`G:/Yangmao-Media/video/<日期>-daily/daily-v<N>/`），按本期内容适配后使用。
- **模板继承制**：每期验收通过后，该期的适配版 builder 即成为下一期的新模板，滚动继承。改包装结构（开屏/转场/片尾/混音）必须走模板改版流程，不许在单期适配里顺手改。
- **builder 负责的包装结构（不可绕过的原因）**：opening-animation 只放母版核准的 2.4 秒并配独立 `opening-welcome.wav` 单句音轨；summary-stage 从开屏结束帧进场，正文 `narration.wav` 不含欢迎语且包装窗口内挖空置静音；纸带转场按栏目边界挂载、窗口内无人声无字幕；`mix.wav` = narration + welcome + 母版纸声（按母版 `index.html` audio 标签相对偏移）；片尾固定 8.6 秒「咩酱帮你找」四件套。手工拼装无法同时满足这些约束——2026-12-05 手搓工程曾导致开屏与摘要叠双咩酱、音轨结构错误、漏挂转场、片尾错版，被站长抓包整期返工。
- **片尾语音固定模板制（12-06 站长指令）**：片尾邀请语「今天的内容就到这里，要查AI羊毛资讯来逛逛羊毛团。」（繁体：「今天的內容就到這裡，要查AI羊毛資訊來逛逛羊毛團。」）在文稿里是每期固定句，**语音不再每期重新合成**——固定复用 2026-12-04 daily-v8 验收母带里的该句录音（简体 `G:/Yangmao-Media/video/2026-12-04-daily/daily-v8/voice-zh-CN/assets/voice/master.wav` 起 500.33s，繁体同目录 voice-zh-Hant 起 507.02s）。配音流水线产出 master 后，将片尾坏句剪掉、在静音区无缝焊接模板句（焊接点两侧均为静音，8ms 淡化防爆音），然后重跑 align。每期新 TTS 只要文稿同句存在就一律替换，不得直接放行——2026-12-05 简体新合成的这句被 TTS 念成音变「被兜记你」并抢速到 3.24 秒（模板句 3.76 秒），被站长判不合格返工。文稿若改动此句文字，必须先走哈基米终审并重新录制模板句，不得混用新旧语音。
- **素材缺口走采集**：画面素材清单里的缺口一律派单给资料员补采（脱敏实截+原件归档），不自己绕道采集，也不许拿纯文字卡顶替可以实截的内容。
- 生成后用 `python J:/PigeonYang/yangmao-ops/tools/daily-video/openmotion_daily_gate.py build` 过门禁，门禁不过不许进预览；预览、验收、导出走 [production.md](production.md) 的命令链。

## 2. 模板使用与禁止私改规约

- **只换文案与数值，不改结构与动效**：套用命名模板时，只替换现有文案槽与数据（必要时微调字号防溢出，且同步更新文本默认值并重开验证），保持原有布局、插画、动作与内部卡点。口播对不上时调整前后剪辑或换模板；改布局/动效必须先获站主设计批准。
- **报清镜头视觉类型**：故事板与审核页在每个镜头旁写明类型（`video` / `image sequence` / `single image` / `named template`）与真实文件名；凡用模板镜头，写明为什么实拍素材无法承载该拍。
- **严禁糊弄退化**：淘汰旧版左对齐留白单卡；连续多镜纯模板、或池里还有多张实证图却拿单图硬撑 > 3 秒，均属不合格。
- **疑似白屏核查**：查前后三帧，仅当匹配核准白屏停顿且前后连续、信息可读时通过；若是资源未加载导致则补截，工程坏镜则修复并复核导出成片。
- **局部返修复核**：局部修改复查受影响卡点；改镜头时长复查前后接点与后移时间；改共用模板复查全部引用；换母带配音全片复查。

## 3. 390px 手机审核页必查项

剪辑师自查用的单页审核文件顶部标明：期次、定稿文案版本、对应可编辑 OpenMotion 工程路径、各语言完整编码手机预览链接；逐镜列出镜头 ID、终版音轨起止时间、口播原句与带最终字幕的 390 CSS 像素原比例截帧（含高亮/转场前后关键帧）。

必查：开屏已带期次标题或主题；价格、单位、周期与门槛同屏可读且**一律阿拉伯数字**；数字/动作领衔并在念到时高亮；密集价格/日期按口播拆拍；咩酱人脸与手势清晰不挡字不压字幕；无演示占位字、无事实漂移、无退化裸页；签发后制作环节发现文案或事实矛盾，带镜头 ID 与时间点报 CEO 协调签发链处理，不直接退回写手（写手交稿即完事）。

## 4. 13 套核准 OpenMotion 模板速查

| 模板名 | 适用场景 | 关键操作与复用说明 |
| --- | --- | --- |
| **咩酱翻头条** | 1–6 条当日摘要 | 用生成器按口播顺序自动算进度条与时长；口播未展开的条目通过生成器单条合并 `tab` 放底栏（卡点排在摘要后不翻页），严禁手插零散 HTML。[说明](../../../video/templates/openmotion-projects/miejiang-summary/TEMPLATE.md) |
| **咩酱点读短文** | 无合适实拍的极短结论拍（替代旧左对齐空卡） | 第一行标签、第二行核心结论、下方补充细节；高亮落在手势指向的收益/动作上；保留咩酱身后净空。[工程入口](http://localhost:4174/?session=45c2ddd0-6e30-457b-ad78-e1469aab4a30&project=ee53255b-c5be-4b1e-b578-fad5b3768008#project/ee53255b-c5be-4b1e-b578-fad5b3768008) |
| **纸拼贴** | 翻出单张信息纸卡 | 通过已注册 `video` 镜头对齐口播。[说明](../../../video/templates/daily-motion-explainers-v1/README.md) |
| **咩酱拆账单** | 有可算省钱差价的价格变动 | 替换核实价格并重算总价与省额，公式紧贴小票。[说明](../../../video/templates/openmotion-projects/miejiang-receipt/TEMPLATE.md) |
| **手绘流程** | 从信源提 3 个要点并回查 1 个条件 | 对齐纸条、印章与回笔动作，底部留字幕区。[说明](../../../video/templates/openmotion-projects/sketch-explainer-review/TEMPLATE.md) |
| **咩酱带你领** | 有资格、步骤与奖励的领取流 | 区分活动截止日与奖励有效期，对齐核验/确认/领奖。[说明](../../../video/templates/openmotion-projects/miejiang-claim/TEMPLATE.md) |
| **咩酱看更新** | 有具体例子的产品/模型更新 | 替换更新点、实例结果、出处与适用档位。[说明](../../../video/templates/openmotion-projects/miejiang-product-update/TEMPLATE.md) |
| **咩酱帮你选** | 恰好两种读者处境对应两条建议 | 对齐两次拨动切换与揭示。[说明](../../../video/templates/openmotion-projects/miejiang-choice/TEMPLATE.md) |
| **咩酱盯额度** | 额度上限与下次重置时间 | 填实测额度、重置时间与时区；保持椅子与脚影随角色联动。[说明](../../../video/templates/openmotion-projects/miejiang-quota/TEMPLATE.md) |
| **咩酱对答案** | 用原始记录核对并纠正 AI 回答 | 对齐画圈、插入项与更正结果，底部留字幕。[说明](../../../video/templates/openmotion-projects/miejiang-factcheck/TEMPLATE.md) |
| **咩酱盯截止** | 原时区与读者时区双标截止日 | 仅在条款确有截止门槛时启用关闸动作。[说明](../../../video/templates/openmotion-projects/miejiang-deadline/TEMPLATE.md) |
| **咩酱验资格** | 顺序核验 3 条领取条件 | 若拒绝点不在第 3 项，同步改闸门动作与状态。[说明](../../../video/templates/openmotion-projects/miejiang-eligibility/TEMPLATE.md) |
| **咩酱接工具** | 展示 AI 调工具、收回执并转回复 | 更新请求、入参/出参与回复，底部留字幕。[说明](../../../video/templates/openmotion-projects/miejiang-tool-call/TEMPLATE.md) |
| **终端图片与视频** | 两张静图引出一段横屏视频节选 | 替换竖图、方图、视频与首帧，字幕置相册下。[说明](../../../video/templates/openmotion-projects/terminal-media-album/TEMPLATE.md) |
| **咩酱帮你找（固定片尾）** | 全部新日报统一片尾（8.6 秒） | 整块置尾，保留 0.3 秒全白停顿与贴纸收黑；品牌名随揭示出现，画面与口播不含网址。[说明](../../../video/templates/openmotion-projects/miejiang-find/TEMPLATE.md) |
