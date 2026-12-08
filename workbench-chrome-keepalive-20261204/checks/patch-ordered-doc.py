import io
p=r'target/ordered-media-058/ORDERED-MEDIA.md'
s=io.open(p,encoding='utf-8').read()
old1='''   blob 源却没有新字节命中时,旧来源的证明不可沿用,链条目作废。
   同一已证明节点绑定 pbs 稳定媒体 ID 即升级 continuity_media_id
   (链名 positional_node_continuity)。'''
assert old1 in s
new1='''   blob 源却没有新字节命中时,旧来源的证明不可沿用,链条目作废。
   同一已证明节点绑定 pbs 稳定媒体 ID 即升级 continuity_media_id
   (链名 positional_node_continuity)。整批作废返回 null 不是观察
   丢失:worker 在装版观察与预算等待两处都把「该有逐位事实却没有」
   当节点序矛盾处理,invalidateOrderedChain 当场作废既有链的节点序
   绑定——平台已在替换内容,旧凭证绝不把换后的排序当成已证事实
   (rev3-prior-chain-dropped-observation 组合路径)。作废只拆键绑定,
   blob 阶段仍在时源字节证据自包含,下一轮真实观察在新链上重建;
   升级完成后才漂移则字节历史已失,如实等执行窗结算,不假借放行。'''
s=s.replace(old1,new1,1)
old2='''## 决策模块离线验证(checks/ordered-proof-check.cjs,48/48 通过(+采集函数批次一致性 7/7))'''
assert old2 in s
new2='''## 决策模块离线验证(checks/ordered-proof-check.cjs,57/57 通过(+采集函数批次一致性 7/7))'''
s=s.replace(old2,new2,1)
io.open(p,'w',encoding='utf-8',newline='\n').write(s)
print('doc patched')
