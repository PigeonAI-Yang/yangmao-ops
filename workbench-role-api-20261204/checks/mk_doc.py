import io
doc='''# 短帖有序多图(0–4 张)执行链契约 —— 候选交付

状态:候选,未部署,未装载,未发实帖。现役 browser-extension/ 零改动。

## 范围与边界

- 冻结分流(服务端):1 张及以下永远冻结 v1 形状(media 对象,逐字不变);
  2–4 张冻结 v2(schema:x_short_media_v2 + images[],无 media 键)。
  v1 路径(纯文/单图)行为零扰动——所有 v2 分支都以 expected.orderedSha /
  isOrdered 为条件,v1 作业永远不进入。
- 能力门:扩展在 next/claim 声明 ordered_media:true。next 按客户端能力
  逐张看形状,跳过多图单让旧客户端领后面的纯文/单图单(跳过不是终态);
  claim 再守一次,拦下时 job:null + upgrade_required:"ordered_media",
  单保持 queued。
- 不做:多图不支持 prepare_only 预填重绑(重绑会破坏节点连续性,v2 作业
  带 reuse_tab 即如实 not_submitted);v2 对账(reconcile)因没有提交前
  连续性链,顺序永远 unproven,如实落待核——不构成重复投递风险。

## 装版证据链(提交前)

1. sourceMediaList 按冻结 images[] 顺序逐张取原件,核 SHA/类型/尺寸;
   任何一张不符整单拒绝,绝不只取第一张或跳过。
2. upload 相位:全部文件按位置装进同一个 DataTransfer,一次赋给
   file input(与旧系统一次多选同一平台动作),逐位复读 input.files
   核 SHA/尺寸/位置,不符不派发 change。bound_files 随结果回 worker。
3. 预览观察:每张 tile 的 DOM 节点用 expando 键标记身份(同一节点跨
   注入保留,React 换节点即换键——链作废不猜修复)。blob 阶段按位置
   读字节 SHA-256 与冻结 id 比对(blob_sha 源字节证据);同一已证明
   节点绑定 pbs 稳定媒体 ID 即升级 continuity_media_id(链名
   positional_node_continuity)。
4. 提交意图要求逐位连续性(全部位置 continuity_media_id),不是仅仅
   blob 字节证明:blob_sha 不携带可对照的稳定 ID,以它提交必然待核。
   升级不来的位置如实等到执行窗结算,不提前点击浪费确认机会。
5. act 相位按位置对比提交意图那一刻的节点键+渲染源快照,换节点/重排/
   换源一律视为已变,不点击。
6. 预算等待循环每次重发 intent 前重跑逐位决策并刷新证据,证明退化
   本轮不发送;过时证据绝不碰服务端。

## 公开回读核验(提交后)

- 唯一可确认证据:提交前经节点连续性绑定的稳定媒体 ID,与原帖
  逐位 media_id 一致(stable_media_ids)。服务端 finish 只认这一级,
  且要求与 intent 时落库的 attachment 证据逐位吻合、计数等于冻结数。
- 宽高比只辅助识别裁切,两张同比例图对调也会通过,单独不构成顺序
  证明——服务端只认 stable_media_ids,宽高比交叉仅作裁切观察记录。
- 无法按稳定 ID 复核顺序时:保留意图与可见原帖,落
  unknown/ordered_media_order_unproven 待核,绝不重发。

## 决策模块离线验证(checks/ordered-proof-check.cjs,15/15 通过)

- 正例:blob 字节证明 → 同节点绑定 ID → 逐位 continuity;media_id 逐位记录。
- CTO 点名反例:同比例两图对调——字节按位置比对当场识破,链上从没有过
  正确字节证明,绑定 ID 也不升级;回读里宽高比交叉为真但 unproven。
- 节点重排链作废;媒体 ID 翻转不再连续;第一眼即 pbs 无字节历史永不
  升级;blob_sha 位置(无 ID 证明)回读永不确认。

## 已知的真实未知数(验收观察点,非缺陷)

1. X 编辑器 blob→pbs 过渡是否复用同一 img DOM 节点。若平台每次换节点,
   连续性永远无法建立,多图单会全部以 ordered_media_continuity_not_established
   停在未提交——这是设计要求的保守行为,届时按实读决定下一步,而非放宽证据。
2. 多图预览 tile 的 naturalWidth/Height 是否暴露原图固有尺寸(影响宽高比
   交叉观察的记录质量;不影响顺序证明本身)。
3. pbs media URL 的 /media/<id> 形态按 `^/media/([A-Za-z0-9_-]{4,64})(?:[/.?]|$)`
   提取;若平台用其他路径形态,ID 提取为空,如实 unproven。

## 文件与散列

- 服务端(当前 src,与一卡多稿合版由 CTO 统一):
  src/extension_jobs.rs SHA256 67E7267FC07416F9F3F4805B1B7CE7B284C2863F7F5553E7B80F3C565DE1B12B
  src/manual_x.rs SHA256 F690E67249F54CFDFCE37A55B71268557816B2855339121802FA1EE2A1D39E8F
- 扩展隔离候选目录:browser-extension-shortmedia/(全量拷贝,增量仅
  background.js 与新增 ordered-proof.js;基于现役 background.js
  F8100FA0FBB4F41AA42843AE9A8A5F29FFEA1FC3EB8D385D05B7702EC337F695 复制,
  未触碰区域与基线逐字一致)
  background.js SHA256 9852BD176324E6CB429BE72ACABFE46735E07D1AFA67657B682F2C1699F53FD0
  ordered-proof.js SHA256 D7F8F8FEE0B1E0474D5BD3CBE3C3676C54A573FC36EC1AD3042CD982E3F63E62
- 后端候选 exe(嵌入 workbench 维护页,不含扩展 worker 文件;扩展文件
  由 Chrome 从磁盘装载):
  state/candidates/yangmao-ops-candidate-20261130-shortmedia.exe
  SHA256 2FCB4915CAD623D09B8B5708AEA0558215EE2F574A3ECCD529221BCB6B8B375F

## 防误激活的结构性保证

1. v2 形状只在冻结 2–4 图时产生;旧扩展永远看不见。
2. 扩展能力声明是显式 opt-in;未声明的客户端在 next 被跳过、claim 被
   upgrade_required 拦下。
3. 候选目录与现役 browser-extension/ 物理隔离;重载/装载归 CTO。
4. 服务端 finish 的 v2 确认臂只在包形状为 OrderedV2 时生效。
'''
io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\ORDERED-MEDIA.md','w',encoding='utf-8').write(doc)
print('ORDERED-MEDIA.md written,',len(doc),'chars')
