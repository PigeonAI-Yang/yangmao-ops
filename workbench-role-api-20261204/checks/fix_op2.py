import io
p=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\ordered-proof.js'
s=io.open(p,encoding='utf-8').read()

old_loop='''  for (let i = 0; i < count; i++) {
    const fact = positions[i];
    const want = approved[i];
    const base = { position: i + 1, loaded: !!fact?.loaded, aspect: fact?.aspect ?? null,
      proof: "unproven", media_id: null, source_sha256: null, chain: null };
    if (!fact) { tiles.push(base); continue; }
    if (typeof fact.sha === "string" && fact.sha === want.id) {
      // 源字节证据自包含且按位置比对:该位置预览 blob 的内容就是
      // 本位置审定原图本身。hash 不属于本位置审定图时不构成证据——
      // 两张图对调在这里就会停下来,而不是互相误认。
      tiles.push({ ...base, proof: "blob_sha", source_sha256: want.id });
      chain[i] = { key: fact.key, proof: "blob_sha", media_id: null, aspect: fact.aspect ?? null };
      continue;
    }
    if (fact.media_id) {
      const prior = chain[i];
      const continuous = orderIntact && prior && prior.key === fact.key &&
        (prior.proof === "blob_sha" || prior.proof === "continuity_media_id") &&
        aspectNear(prior.aspect, fact.aspect) &&
        (prior.media_id === null || prior.media_id === fact.media_id) &&
        aspectNear(fact.aspect, want && want.width && want.height ? want.width / want.height : null);
      if (continuous) {
        tiles.push({ ...base, proof: "continuity_media_id", media_id: fact.media_id,
          chain: "positional_node_continuity" });
        chain[i] = { key: fact.key, proof: "continuity_media_id", media_id: fact.media_id, aspect: fact.aspect ?? null };
        continue;
      }
      // 第一眼就是 pbs(无 blob 历史)或链断:不可信,如实未证明。
      tiles.push({ ...base, media_id: fact.media_id });
      if (!prior) chain[i] = null;
      continue;
    }
    tiles.push(base);
    chain[i] = null;
  }'''

new_loop='''  for (let i = 0; i < count; i++) {
    const fact = positions[i];
    const want = approved[i];
    const base = { position: i + 1, loaded: !!fact?.loaded, aspect: fact?.aspect ?? null,
      proof: "unproven", media_id: null, source_sha256: null, chain: null };
    if (!fact) { tiles.push(base); continue; }
    const prior = chain[i];
    const sameKey = orderIntact && prior && prior.key === fact.key;
    // 正向矛盾烧毁:同一节点上的确定事实与既有证明相悖,该位置的链
    // 条目当场作废,旧凭证不得沿用。烧毁只认确定事实——加载中读不到
    // 字节或尺寸不构成矛盾,该位置只是未证明(留在原状态等待)。
    const shaDefinite = typeof fact.sha === "string" && fact.sha !== null;
    const shaContradicts = shaDefinite && fact.sha !== want.id;
    if (sameKey && (
      (prior.media_id !== null && fact.media_id && fact.media_id !== prior.media_id) ||
      (prior.aspect != null && fact.aspect != null && !aspectNear(prior.aspect, fact.aspect)) ||
      (prior.proof === "blob_sha" && shaContradicts) ||
      (prior.proof === "continuity_media_id" && fact.src_kind === "blob" && shaDefinite) ||
      (prior.proof === "continuity_media_id" && fact.src_kind === "blob" && !shaDefinite && fact.src_kind != null)
    )) {
      chain[i] = null;
    }
    if (typeof fact.sha === "string" && fact.sha === want.id) {
      // 源字节证据自包含且按位置比对:该位置预览 blob 的内容就是
      // 本位置审定原图本身。hash 不属于本位置审定图时不构成证据——
      // 两张图对调在这里就会停下来,而不是互相误认。
      tiles.push({ ...base, proof: "blob_sha", source_sha256: want.id });
      chain[i] = { key: fact.key, proof: "blob_sha", media_id: null, aspect: fact.aspect ?? null, src: fact.src ?? null };
      continue;
    }
    if (fact.media_id) {
      const priorLive = chain[i];
      const continuous = sameKey && priorLive && priorLive.key === fact.key &&
        (priorLive.proof === "blob_sha" || priorLive.proof === "continuity_media_id") &&
        aspectNear(priorLive.aspect, fact.aspect) &&
        (priorLive.media_id === null || priorLive.media_id === fact.media_id) &&
        aspectNear(fact.aspect, want && want.width && want.height ? want.width / want.height : null);
      if (continuous) {
        tiles.push({ ...base, proof: "continuity_media_id", media_id: fact.media_id,
          chain: "positional_node_continuity" });
        chain[i] = { key: fact.key, proof: "continuity_media_id", media_id: fact.media_id, aspect: fact.aspect ?? null, src: fact.src ?? null };
        continue;
      }
      // 第一眼就是 pbs(无 blob 历史)、链断或证据失据:不可信,如实未证明。
      // continuity 评估失败若源于正向矛盾,条目已在上面的烧毁步清空;
      // 此处再把任何残留(含本无先证的)清掉,翻转后翻回也借不到旧链。
      tiles.push({ ...base, media_id: fact.media_id });
      chain[i] = null;
      continue;
    }
    // 无 media_id 且无 SHA 命中:未证明。SHA 确定的相悖已由烧毁步清空
    // 条目;其余(读取失败/加载中)不构成正向矛盾,但也绝不留置与当前
    // 源相悖的旧 blob 凭证——同节点的既有条目只有在事实仍一致时才保留。
    tiles.push(base);
    if (!(sameKey && prior.proof === "blob_sha" && !shaDefinite)) chain[i] = null;
  }'''
assert old_loop in s,'loop anchor missing'
s=s.replace(old_loop,new_loop)
io.open(p,'w',encoding='utf-8').write(s)
print('decision loop rewritten')
