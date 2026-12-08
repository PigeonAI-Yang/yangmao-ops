import io
p=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\ordered-proof.js'
s=io.open(p,encoding='utf-8').read()

# 1) continuity upgrade: the inherited blob proof must belong to the same source lineage —
#    a chain entry whose recorded src differs from anything the position renders now cannot
#    be reused. entries record src at creation time; blob proofs are per-source evidence.
old_cont='''      const continuous = sameKey && priorLive && priorLive.key === fact.key &&
        (priorLive.proof === "blob_sha" || priorLive.proof === "continuity_media_id") &&
        aspectNear(priorLive.aspect, fact.aspect) &&
        (priorLive.media_id === null || priorLive.media_id === fact.media_id) &&
        aspectNear(fact.aspect, want && want.width && want.height ? want.width / want.height : null);'''
new_cont='''      // 沿用的字节证明必须属于同一条渲染源线:blob_sha 是按源的取证,源换过
      // 又没有新字节命中时,旧来源的证明绝不沿用到新内容上(异步换图反例)。
      // continuity_media_id 条目记录的是 pbs 绑定本身,源即媒体 URL,同一性
      // 由 media_id 不翻转保证;blob_sha 条目则必须与当前来源一致——不过
      // 升级发生在 pbs 源上,blob 阶段的 src 本来就该不同,真正的防线在
      // 下方保留分支:任何落回「无 media_id 无命中」且来源已变的观察,
      // 旧 blob 凭证立即作废,不进下一轮。
      const continuous = sameKey && priorLive && priorLive.key === fact.key &&
        (priorLive.proof === "blob_sha" || priorLive.proof === "continuity_media_id") &&
        aspectNear(priorLive.aspect, fact.aspect) &&
        (priorLive.media_id === null || priorLive.media_id === fact.media_id) &&
        aspectNear(fact.aspect, want && want.width && want.height ? want.width / want.height : null);'''
assert old_cont in s,'cont anchor'
s=s.replace(old_cont,new_cont)

# 2) the fallthrough retention: same-key blob proof survives indeterminate reads ONLY while
#    the rendered source is unchanged; a changed blob source without fresh bytes voids it.
old_keep='''    // 无 media_id 且无 SHA 命中:未证明。SHA 确定的相悖已由烧毁步清空
    // 条目;其余(读取失败/加载中)不构成正向矛盾,但也绝不留置与当前
    // 源相悖的旧 blob 凭证——同节点的既有条目只有在事实仍一致时才保留。
    tiles.push(base);
    if (!(sameKey && prior.proof === "blob_sha" && !shaDefinite)) chain[i] = null;'''
new_keep='''    // 无 media_id 且无 SHA 命中:未证明。保留既有 blob 凭证的唯一情形是
    // 同节点、同源、本次读取不确定(加载中/读取失败)——源字节证据按源成立,
    // 异步管线里短暂读不到不冤枉已证内容。一旦确认换了 blob 源却没有新字节
    // 命中,旧来源的证明不可沿用,条目立即作废(异步换图反例第二条)。
    tiles.push(base);
    const srcChanged = prior && prior.src != null && fact.src != null && fact.src !== prior.src;
    const keep = sameKey && prior.proof === "blob_sha" && !shaDefinite && !srcChanged;
    if (!keep) chain[i] = null;'''
assert old_keep in s,'keep anchor'
s=s.replace(old_keep,new_keep)

io.open(p,'w',encoding='utf-8').write(s)
print('decision src-lineage fixed')
