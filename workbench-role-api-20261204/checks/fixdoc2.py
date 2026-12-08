import io, shutil, hashlib
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\ORDERED-MEDIA.md'
s=io.open(p,encoding='utf-8').read()

old3="""3. 预览观察:每张 tile 的 DOM 节点用 expando 键标记身份(同一节点跨
   注入保留,React 换节点即换键——链作废不猜修复)。blob 阶段按位置
   读字节 SHA-256 与冻结 id 比对(blob_sha 源字节证据);同一已证明
   节点绑定 pbs 稳定媒体 ID 即升级 continuity_media_id(链名
   positional_node_continuity)。"""
new3="""3. 预览观察:每张 tile 的 DOM 节点用 expando 键标记身份(同一节点跨
   注入保留,React 换节点即换键——链作废不猜修复)。blob 阶段按位置
   读字节 SHA-256 与冻结 id 比对(blob_sha 源字节证据);散列缓存键控
   在节点+当前 blob 源上,同一节点换源必然重新取证,旧源字节证据绝不
   贴到新内容(同节点互换 blob 不污染证据)。同一已证明节点绑定 pbs
   稳定媒体 ID 即升级 continuity_media_id(链名 positional_node_continuity)。"""
assert old3 in s,'a3 missing'
s=s.replace(old3,new3)

old4="""4. 扩展与后端均要求逐位连续性（全部位置都是 continuity_media_id 且 ID 各不相同）。
   仅有 blob 字节证明或两个位置共享媒体 ID 时，后端不会写入提交意图。
   升级不来的位置如实等到执行窗结算,不提前点击浪费确认机会。"""
new4="""4. 扩展与后端均要求逐位连续性（全部位置都是 continuity_media_id 且 ID 各不相同）。
   仅有 blob 字节证明或两个位置共享媒体 ID 时，后端不会写入提交意图。
   升级不来的位置如实等到执行窗结算,不提前点击浪费确认机会。
   失据即烧不沿旧凭证:同一节点上媒体 ID 翻转、确定的宽高比不符、
   已证内容被确定的相异字节替换、升级后渲染源回退 blob,该位置链条目
   当场作废;翻转后翻回也借不到旧链。烧毁不是终态——位置可用当前真实
   blob 的源字节证据重建新链,但旧凭证绝不沿用到新内容。过渡性缺失
   (加载中读不到字节或尺寸)不构成正向矛盾,不烧但如实未证明。"""
assert old4 in s,'a4 missing'
s=s.replace(old4,new4)

s=s.replace('20/20 通过','39/39 通过')
# extend the verification bullet list
oldv="""- 正例:blob 字节证明 → 同节点绑定 ID → 逐位 continuity;media_id 逐位记录。
- CTO 点名反例:同比例两图对调——字节按位置比对当场识破,链上从没有过
  正确字节证明,绑定 ID 也不升级;回读里宽高比交叉为真但 unproven。
- 节点重排链作废;媒体 ID 翻转不再连续;第一眼即 pbs 无字节历史永不
  升级;blob_sha 位置(无 ID 证明)回读永不确认。"""
newv="""- 正例:blob 字节证明 → 同节点绑定 ID → 逐位 continuity;media_id 逐位记录。
- CTO 点名反例:同比例两图对调——字节按位置比对当场识破,链上从没有过
  正确字节证明,绑定 ID 也不升级;回读里宽高比交叉为真但 unproven。
- CTO 复现件(current-four-same-node-swap):四张同尺寸同节点互换前两张
  blob 再升级——换源重取证后位置1/2失证烧毁,错序走不到提交;未动位置
  诚实升级不受牵连;正序四位置全链可提交、公开回读可确认。
- 媒体 ID 翻转后翻回不借旧链复活;升级后回退 blob 即烧毁(回退到真实
  相同字节可重建,回退到相异内容永不命中);加载中尺寸读不出不烧毁,
  完成后同一媒体 ID 可证成。
- 节点重排链作废;第一眼即 pbs 无字节历史永不升级;blob_sha 位置
  (无 ID 证明)回读永不确认。"""
assert oldv in s,'av missing'
s=s.replace(oldv,newv)

io.open(p,'w',encoding='utf-8').write(s)
shutil.copy2(p,r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\ORDERED-MEDIA.md')
print('doc updated sha',hashlib.sha256(open(p,'rb').read()).hexdigest().upper()[:16])
# final hashes
def sha(pp): return hashlib.sha256(open(pp,'rb').read()).hexdigest().upper()
for f in ('background.js','ordered-proof.js'):
    print(f, sha(r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\\'+f)[:16], sha(r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\\'+f))
print('ORDERED-MEDIA.md', sha(r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\ORDERED-MEDIA.md'))
