# 短帖有序多图(0–4 张)执行链契约 —— 候选交付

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
- 多图不支持 prepare_only 预填重绑（v2 作业带 reuse_tab 保持未提交）。
  只读对账可沿用同一次提交已持久化的逐位证据；历史证据不全、重复或不符时，
  仍是待核，不重新取得提交权限。

## 装版证据链(提交前)

1. sourceMediaList 按冻结 images[] 顺序逐张取原件,核 SHA/类型/尺寸;
   任何一张不符整单拒绝,绝不只取第一张或跳过。
2. upload 相位:全部文件按位置装进同一个 DataTransfer,一次赋给
   file input(与旧系统一次多选同一平台动作),逐位复读 input.files
   核 SHA/尺寸/位置,不符不派发 change。bound_files 随结果回 worker。
3. 预览观察:每张 tile 的 DOM 节点用 expando 键标记身份(同一节点跨
   注入保留,React 换节点即换键——链作废不猜修复)。blob 阶段按位置
   读字节 SHA-256 与冻结 id 比对(blob_sha 源字节证据);散列缓存键控
   在节点+当前 blob 源上,同一节点换源必然重新取证,旧源字节证据绝不
   贴到新内容(同节点互换 blob 不污染证据)。逐位置采集是异步的——
   参照(键/来源/节点对象)在循环开始前逐位冻结,整批返回前复核:
   任何一处漂移都说明观察跨越了平台的异步替换,整批作废返回 null,
   半个字节也不交给证据链;重试轮拿到稳定后的真实状态。确认换了
   blob 源却没有新字节命中时,旧来源的证明不可沿用,链条目作废。
   同一已证明节点绑定 pbs 稳定媒体 ID 即升级 continuity_media_id
   (链名 positional_node_continuity)。
4. 扩展与后端均要求逐位连续性（全部位置都是 continuity_media_id 且 ID 各不相同）。
   仅有 blob 字节证明或两个位置共享媒体 ID 时，后端不会写入提交意图。
   升级不来的位置如实等到执行窗结算,不提前点击浪费确认机会。
   失据即烧不沿旧凭证:同一节点上媒体 ID 翻转、确定的宽高比不符、
   已证内容被确定的相异字节替换、升级后渲染源回退 blob,该位置链条目
   当场作废;翻转后翻回也借不到旧链。烧毁不是终态——位置可用当前真实
   blob 的源字节证据重建新链,但旧凭证绝不沿用到新内容。过渡性缺失
   (加载中读不到字节或尺寸)不构成正向矛盾,不烧但如实未证明。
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

## 决策模块离线验证(checks/ordered-proof-check.cjs,48/48 通过(+采集函数批次一致性 7/7))

- 正例:blob 字节证明 → 同节点绑定 ID → 逐位 continuity;media_id 逐位记录。
- CTO 点名反例:同比例两图对调——字节按位置比对当场识破,链上从没有过
  正确字节证明,绑定 ID 也不升级;回读里宽高比交叉为真但 unproven。
- CTO 复现件(current-four-same-node-swap):四张同尺寸同节点互换前两张
  blob 再升级——换源重取证后位置1/2失证烧毁,错序走不到提交;未动位置
  诚实升级不受牵连;正序四位置全链可提交、公开回读可确认。
- CTO 异步反例(async-swap-review):采集中途节点换源/换键,批次参照在
  循环开始前逐位冻结,复核不符整批作废(真实采集函数 7/7:一致通过、
  中途换源作废、键漂移作废、同源命中缓存、换源重新取证);已证明后换
  新 blob 源且读取失败,旧来源证明不沿用——错序升级不通过;同源读取
  失败不烧毁(正常异步语义保留),新源新字节命中后可正常重建。
- 媒体 ID 翻转后翻回不借旧链复活;升级后回退 blob 即烧毁(回退到真实
  相同字节可重建,回退到相异内容永不命中);加载中尺寸读不出不烧毁,
  完成后同一媒体 ID 可证成。
- 节点重排链作废;第一眼即 pbs 无字节历史永不升级;blob_sha 位置
  (无 ID 证明)回读永不确认。

## 对账路径(interrupted publish 的 read-only reconcile)

- 同一 unknown 原单的只读对账:服务端在 reconcile 动作从该单 attachment
  事件取出 intent 落账时的逐位连续性媒体 ID,作为 ordered_proven_ids
  随包发给回读端。这是历史记录的对照提示——客户端不能拿它或任何自报
  ID 当证明;服务端 finish 落账时用库里的原始记录独立复核,两边对不上
  就不确认。
- 证据缺失或位置无 continuity:ordered_proven_ids 为空数组或对应位置
  null,公开回读再完美也必然 unproven——提交凭证只在意图落账那一刻
  存在,无法再次获得。结果保持 unknown 待人工,不重投。
- 能力门同样守对账:v2 包的对账请求必须由声明 ordered_media 能力的
  扩展发起,旧客户端明确 409 拒绝(人工单次动作,可见原因优于沉默)。
- 回读全程不开编辑器、不写草稿;缺证、顺序不一致、回读计数不符均落
  unknown,不开第二条出路。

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
