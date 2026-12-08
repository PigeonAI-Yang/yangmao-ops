import io
p=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\background.js'
s=io.open(p,encoding='utf-8').read()
old="""  // 有序多图预览事实采集:只有本单是 v2 形状(expected.orderedSha)才发生。
  // 节点身份用 DOM expando 键——同一节点跨注入保留,React 换节点即换键,
  // 链断由决策模块裁决,这里不猜测修复。blob 内容按 SHA-256 读字节,
  // 是源字节证据;同一 blob 的哈希缓存在节点上,内容不可变不会漂移。"""
new="""  // 有序多图预览事实采集:只有本单是 v2 形状(expected.orderedSha)才发生。
  // 节点身份用 DOM expando 键——同一节点跨注入保留,React 换节点即换键,
  // 链断由决策模块裁决,这里不猜测修复。blob 内容按 SHA-256 读字节,
  // 是源字节证据;散列缓存键控在节点+当前 blob 源上——同一节点换源必然
  // 重新取证,旧源的字节证据绝不贴到新内容(同节点互换 blob 的反例)。"""
assert old in s,'comment anchor missing'
s=s.replace(old,new)
io.open(p,'w',encoding='utf-8').write(s)
print('comment updated')
