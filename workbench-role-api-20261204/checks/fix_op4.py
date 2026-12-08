import io
p=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\ordered-proof.js'
s=io.open(p,encoding='utf-8').read()
old='''      (prior.proof === "continuity_media_id" && fact.src_kind === "blob" && shaDefinite)
    )) {
      chain[i] = null;
    }'''
new='''      (prior.proof === "continuity_media_id" && fact.src_kind === "blob")
    )) {
      chain[i] = null;
    }'''
assert old in s
s=s.replace(old,new)
# also update the explanatory comment for the burn conditions
old2='''    // 正向矛盾烧毁:同一节点上的确定事实与既有证明相悖,该位置的链
    // 条目当场作废,旧凭证不得沿用。烧毁只认确定事实——加载中读不到
    // 字节或尺寸不构成矛盾,该位置只是未证明(留在原状态等待)。'''
new2='''    // 正向矛盾烧毁:同一节点上的确定事实与既有证明相悖,该位置的链
    // 条目当场作废,旧凭证不得沿用——媒体 ID 翻转、确定的宽高比不符、
    // 已证内容被确定的相异字节替换、升级后渲染源回退到 blob(绑定证据
    // 已死,与字节能否读取无关)。烧毁只认确定事实——加载中读不到字节
    // 或尺寸不构成矛盾,该位置只是未证明(留在原状态等待)。'''
assert old2 in s
s=s.replace(old2,new2)
io.open(p,'w',encoding='utf-8').write(s)
print('tightened')
