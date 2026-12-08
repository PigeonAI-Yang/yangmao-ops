import io
p=r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'
t=io.open(p,encoding='utf-8').read()

# Fix 1: chain name in intent arm
old1='t["chain"].as_str()==Some("single_position_swap"))&&'
new1='t["chain"].as_str()==Some("positional_node_continuity"))&&'
assert t.count(old1)==1,('fix1 count',t.count(old1))
t=t.replace(old1,new1)

# Fix 2: finish confirmed v2 arm — per-position proof must be stable media id continuity only
old2='''                                        // 第一证:提交前经连续性证明的媒体 ID 与原帖逐位一致。
                                        if tile["proof"].as_str()==Some("continuity_media_id"){
                                            return tile["media_id"].as_str().is_some()
                                                &&tile["media_id"]==item["media_id"];
                                        }
                                        // 第二证:blob 字节级证明的位置,原帖无 ID 可对照时,
                                        // 按逐位宽高比交叉(2% 容差)。同比例对调的风险由
                                        // 客户端的 order_proof 分级承担:客户端只在
                                        // order_proof 为 stable_media_ids 或 positional_aspect
                                        // 时才给出 media_verified,服务端只验证两条证据链
                                        // 互相吻合且与冻结计数一致。
                                        match (tile["aspect"].as_f64(),item["aspect"].as_f64()){
                                            (Some(a),Some(b)) if a>0.0&&b>0.0=>((a-b)/a).abs()<=0.02,
                                            _=>false,
                                        }
                                    });
                                    per_position&&r["media_order_proof"].as_str()
                                        .is_some_and(|proof|matches!(proof,"stable_media_ids"|"positional_aspect"))'''
new2='''                                        // 唯一可确认的顺序证据:提交前经节点连续性证明
                                        // 绑定的稳定媒体 ID,与原帖逐位 ID 一致。宽高比
                                        // 只辅助识别裁切,两张同比例图对调也会通过,按
                                        // 收紧口径不构成顺序证明;blob_sha 字节证据只
                                        // 证明上传内容,不携带可对照的稳定 ID,没有
                                        // 连续性升级的位置无法复核顺序,留在待核。
                                        tile["proof"].as_str()==Some("continuity_media_id")&&
                                            tile["media_id"].as_str().is_some()&&
                                            tile["media_id"]==item["media_id"]
                                    });
                                    per_position&&r["media_order_proof"].as_str()==Some("stable_media_ids")'''
assert t.count(old2)==1,('fix2 count',t.count(old2))
t=t.replace(old2,new2)

io.open(p,'w',encoding='utf-8',newline='').write(t)
print('both fixes applied')
print('remaining positional_aspect hits:',t.count('positional_aspect'))
print('remaining single_position_swap hits:',t.count('single_position_swap'))
print('paren balance:',t.count('(')-t.count(')'),'brace:',t.count('{')-t.count('}'))
