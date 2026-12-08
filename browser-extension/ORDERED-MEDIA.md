# 短帖有序多图(0–4 张)执行链契约 —— 2026-12-05 上传会话绑定链

状态:现役执行链(替代 2026-11-30 节点连续性候选)。旧链
(positional_node_continuity:预览瓷砖 blob→pbs 升级绑定稳定媒体 ID)
经 2026-12-05 真实发帖器实测证伪:现行 X 发帖预览瓷砖永远不离开
blob:本地对象源,任何位置都等不到 pbs 媒体 ID,多图单必然全部停在
装版观察环(ordered_preview_not_proven),生产三张多图单全灭(80/81/83)。
上传本身完全成功——失败的是证据链,不是平台动作。

## 新链一句话

媒体 ID 不靠瓷砖等到,而靠平台上传协议自带:FINALIZE 请求的
original_md5 就是源文件原始字节的 MD5(经 openssl 独立复核实锚,
PNG 与 JPEG 均如此;JPEG 服务端重编码但 original_md5/total_bytes
仍对应源文件)。同一 FINALIZE 响应里的数值媒体 ID 由此与审定原图
按内容绑定,与 DOM 顺序无关。

## 范围与边界(与冻结分流不变)

- 冻结分流(服务端):1 张及以下永远冻结 v1 形状(media 对象,逐字不变);
  2–4 张冻结 v2(schema:x_short_media_v2 + images[],无 media 键)。
  v1 路径(纯文/单图)行为零扰动。
- 能力门:扩展在 next/claim 声明 ordered_media:true;对账同样受守。
- 多图不支持 prepare_only 预填重绑;v2 冻结包图片按 layout 顺序审定,
  同一张图不能重复占位(sha256 逐位唯一)——重复源文件本身就装不了版。

## 网络取证(chrome.debugger Network 域,upload-bind.js)

- 提交意图所在标签挂 Network 域捕获:仅记录 upload.x.com 的媒体上传
  请求 URL(INIT/FINALIZE)与 x.com GraphQL 的 CreateTweet/TweetDetail
  请求;响应体仅按惰性清单提取(上限 2 MB),CreateTweet 请求体只留
  前 8 KB 作诊断。
- 上传在上传相位前挂捕;捕获挂不上整单按
  upload_capture_unavailable 拒发(不降级提交);结案前统一断开,
  调试器会话绝不带出本单。
- 会话收集(纯粹内容函数,checkable):同一条 FINALIZE 在服务工作者
  透传下会出现两次(XHR 与 Other),按 (media_id, original_md5) 内容
  去重;同一 media_id 配两个不同 md5 是矛盾,该会话作废,整单落拒。
- 绑定按内容归位:冻结逐位 md5(库字节算)恰好在会话里配对唯一
  媒体 ID;同 md5 多会话(同图传两次)视为歧义落拒;游离会话
  (审定清单之外的上传)意味着「多传一张再宣称顺序」的歧义窗,整单拒收。

## 装版证据链(提交前)

1. sourceMediaList 按冻结 images[] 顺序逐张取原件,核 SHA/类型/尺寸,
   逐字节 MD5 随件携带。
2. upload 相位按位置一次赋给 file input(与旧系统一次多选同一平台
   动作),逐位复读核 SHA;bound_files 回 worker。
3. 预览观察沿用 blob_sha 源字节证明(节点身份、批次漂移作废、
   失据即烧的全部既有纪律不变);每轮观察重算上传会话绑定注入瓷砖:
   chain=upload_session_md5 + 数值 media_id。
4. 提交门(扩展与后端同则):全部位置 proof=blob_sha 且
   chain=upload_session_md5 且逐位数值媒体 ID 互不相同。服务端的
   独立复核不靠客户端的 md5 字段:用库里原图字节自算 MD5,必须在
   证据 upload_sessions 里找到 md5 与该位媒体 ID 恰好唯一配对的会话;
   会话数与位置数不等(游离上传)落拒。
5. 预算等待循环每次重发 intent 前重跑逐位决策+重算绑定并刷新证据。

## 公开回读核验(提交后)

- 原帖 DOM 只暴露 pbs 文件名媒体键(15 字符),不是数值上传媒体 ID——
  DOM 单独永远补不齐链。确认证据是三重逐位吻合:
  ① 提交前上传会话绑定的逐位数值媒体 ID(服务端 intent 落库存档,
     对账路径由服务端发回对照,客户端不能自报);
  ② 帖子 JSON extended_entities.media 的逐位 id_str(TweetDetail/
     CreateTweet 响应,平台按展示顺序给出);
  ③ 同一份 JSON 逐位 media_url_https 的文件名键与该位 DOM 观察的
     媒体键一致(证明渲染的就是 JSON 声明的顺序)。
  三重全齐才是 stable_media_ids,服务端 finish 还要求回读数值媒体 ID
  与落库绑定逐位一致、计数等于冻结数。
- 拿不到帖子 JSON(服务工作者缓存直出、网络抖动等)是证据缺席:
  落 unknown/ordered_media_order_unproven 待核,绝不重发。
- 宽高比依旧只作裁切观察记录,不构成顺序证明。

## 已知取舍(验收记录须如实携带)

1. 提交前无法从上传侧证明显示顺序:CreateTweet 载荷里 media 数组的
   顺序不可见(平台可能重排,如按纵横比)。代价是保守方向:若平台
   重排,单落待核而绝不静默错序;已在 2026-12-05 实帖观察样本
   (2 图 PNG/JPEG)中验证顺序保持。
2. 帖子 JSON 依赖 Network 捕获;捕获缺席走待核,不放宽。
3. CreateTweet 请求体仅留诊断件(8 KB),不作为证据。
4. chrome.debugger 捕获期间 X 页面顶部出现平台调试横幅;捕获窗口
   只覆盖本单上传至结案,随结案断开。

## 对账路径(interrupted publish 的 read-only reconcile)

- 服务端从该单 attachment 事件取出 intent 落账时的逐位绑定媒体 ID,
  作为 ordered_proven_ids 随包发给回读端;finish 落账时用库里的原始
  记录独立复核。对账标签在导航到永久链接前新挂 Network 捕获以取得
  TweetDetail;挂不上或 JSON 缺席则回读必然 unproven,保持待核,不
  重投。历史旧链证据(continuity_media_id)不满足新形状,自然落拒——
  旧链本来就从未成功提交过任何一单,没有历史负担。

## 离线验证

- checks/upload-bind-check.cjs 34/34:MD5 对照 Node crypto、会话
  去重、矛盾作废、逐位绑定、重复图组匹配、游离会话落拒、三重
  回读核验、extended_entities 提取。
- checks/ordered-proof-check.cjs 67/67:既有节点身份/批次/烧毁纪律
  全部保留,提交门改为新链(6 条旧 continuity 正向断言按新门重写,
  10 条 newgate 用例覆盖伪造/缺位/重复 ID)。

## 防误激活的结构性保证(不变)

1. v2 形状只在冻结 2–4 图时产生;旧扩展永远看不见。
2. 扩展能力声明是显式 opt-in;未声明客户端在 next 跳过、claim 拦下。
3. 服务端 finish 的 v2 确认臂只在包形状为 OrderedV2 时生效,且
   只认新链形状的证据。
