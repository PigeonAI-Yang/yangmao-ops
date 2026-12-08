import io
p=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\ordered-proof.js'
s=io.open(p,encoding='utf-8').read()

# fix 1: simplify burn list — only positive contradictions; drop the wrong "retreat with indeterminate sha" condition
old_burn='''    if (sameKey && (
      (prior.media_id !== null && fact.media_id && fact.media_id !== prior.media_id) ||
      (prior.aspect != null && fact.aspect != null && !aspectNear(prior.aspect, fact.aspect)) ||
      (prior.proof === "blob_sha" && shaContradicts) ||
      (prior.proof === "continuity_media_id" && fact.src_kind === "blob" && shaDefinite) ||
      (prior.proof === "continuity_media_id" && fact.src_kind === "blob" && !shaDefinite && fact.src_kind != null)
    )) {
      chain[i] = null;
    }'''
new_burn='''    if (sameKey && (
      (prior.media_id !== null && fact.media_id && fact.media_id !== prior.media_id) ||
      (prior.aspect != null && fact.aspect != null && !aspectNear(prior.aspect, fact.aspect)) ||
      (prior.proof === "blob_sha" && shaContradicts) ||
      (prior.proof === "continuity_media_id" && fact.src_kind === "blob" && shaDefinite)
    )) {
      chain[i] = null;
    }'''
assert old_burn in s,'burn anchor missing'
s=s.replace(old_burn,new_burn)

# fix 2: on continuity failure, burn ONLY positive contradictions (media flip / definite
# aspect mismatch); transient indeterminacy keeps the entry alive but unproven this round.
old_fail='''      // 第一眼就是 pbs(无 blob 历史)、链断或证据失据:不可信,如实未证明。
      // continuity 评估失败若源于正向矛盾,条目已在上面的烧毁步清空;
      // 此处再把任何残留(含本无先证的)清掉,翻转后翻回也借不到旧链。
      tiles.push({ ...base, media_id: fact.media_id });
      chain[i] = null;
      continue;'''
new_fail='''      // 第一眼就是 pbs(无 blob 历史)、链断或证据失据:不可信,如实未证明。
      // continuity 失败的处置分两类——正向矛盾(媒体 ID 翻转、确定的宽高比
      // 不符)烧毁条目,翻转后翻回也借不到旧链;过渡性缺失(加载中尺寸未定)
      // 不烧,条目留待后续观察重新证成,但本轮证明等级仍如实未证明。
      tiles.push({ ...base, media_id: fact.media_id });
      const positiveContradiction = !sameKey || !priorLive ||
        (priorLive.media_id !== null && fact.media_id !== priorLive.media_id) ||
        (priorLive.aspect != null && fact.aspect != null && !aspectNear(priorLive.aspect, fact.aspect));
      if (positiveContradiction) chain[i] = null;
      continue;'''
assert old_fail in s,'fail anchor missing'
s=s.replace(old_fail,new_fail)
io.open(p,'w',encoding='utf-8').write(s)
print('burn semantics fixed')
