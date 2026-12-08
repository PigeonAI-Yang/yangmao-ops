import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\ORDERED-MEDIA.md'
t=io.open(p,encoding='utf-8').read()
old='''## 已知的真实未知数(验收观察点,非缺陷)'''
new='''## 对账路径(interrupted publish 的 read-only reconcile)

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

## 已知的真实未知数(验收观察点,非缺陷)'''
assert t.count(old)==1
t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('doc updated')
