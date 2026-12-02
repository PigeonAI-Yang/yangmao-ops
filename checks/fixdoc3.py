import io, shutil, hashlib
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\ORDERED-MEDIA.md'
s=io.open(p,encoding='utf-8').read()

old="""3. 预览观察:每张 tile 的 DOM 节点用 expando 键标记身份(同一节点跨
   注入保留,React 换节点即换键——链作废不猜修复)。blob 阶段按位置
   读字节 SHA-256 与冻结 id 比对(blob_sha 源字节证据);散列缓存键控
   在节点+当前 blob 源上,同一节点换源必然重新取证,旧源字节证据绝不
   贴到新内容(同节点互换 blob 不污染证据)。同一已证明节点绑定 pbs
   稳定媒体 ID 即升级 continuity_media_id(链名 positional_node_continuity)。"""
new="""3. 预览观察:每张 tile 的 DOM 节点用 expando 键标记身份(同一节点跨
   注入保留,React 换节点即换键——链作废不猜修复)。blob 阶段按位置
   读字节 SHA-256 与冻结 id 比对(blob_sha 源字节证据);散列缓存键控
   在节点+当前 blob 源上,同一节点换源必然重新取证,旧源字节证据绝不
   贴到新内容(同节点互换 blob 不污染证据)。逐位置采集是异步的——
   参照(键/来源/节点对象)在循环开始前逐位冻结,整批返回前复核:
   任何一处漂移都说明观察跨越了平台的异步替换,整批作废返回 null,
   半个字节也不交给证据链;重试轮拿到稳定后的真实状态。确认换了
   blob 源却没有新字节命中时,旧来源的证明不可沿用,链条目作废。
   同一已证明节点绑定 pbs 稳定媒体 ID 即升级 continuity_media_id
   (链名 positional_node_continuity)。"""
assert old in s,'a3 missing'
s=s.replace(old,new)
s=s.replace('39/39 通过','48/48 通过(+采集函数批次一致性 7/7)')

oldv2="""- CTO 复现件(current-four-same-node-swap):四张同尺寸同节点互换前两张
  blob 再升级——换源重取证后位置1/2失证烧毁,错序走不到提交;未动位置
  诚实升级不受牵连;正序四位置全链可提交、公开回读可确认。"""
newv2="""- CTO 复现件(current-four-same-node-swap):四张同尺寸同节点互换前两张
  blob 再升级——换源重取证后位置1/2失证烧毁,错序走不到提交;未动位置
  诚实升级不受牵连;正序四位置全链可提交、公开回读可确认。
- CTO 异步反例(async-swap-review):采集中途节点换源/换键,批次参照在
  循环开始前逐位冻结,复核不符整批作废(真实采集函数 7/7:一致通过、
  中途换源作废、键漂移作废、同源命中缓存、换源重新取证);已证明后换
  新 blob 源且读取失败,旧来源证明不沿用——错序升级不通过;同源读取
  失败不烧毁(正常异步语义保留),新源新字节命中后可正常重建。"""
assert oldv2 in s,'av2 missing'
s=s.replace(oldv2,newv2)
io.open(p,'w',encoding='utf-8').write(s)
shutil.copy2(p,r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\ORDERED-MEDIA.md')
print('doc sha',hashlib.sha256(open(p,'rb').read()).hexdigest().upper())
