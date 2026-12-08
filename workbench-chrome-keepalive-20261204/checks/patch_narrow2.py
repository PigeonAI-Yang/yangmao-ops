p=r'target/article-cover-resume-20261201/backend-source/src/article_transport.rs'
src=open(p,encoding='utf-8').read()

old='''            let mut allowed=total<3;
            if !allowed&&total>=1 {
                let narrow:(i64,Option<String>)=tx.query_row("SELECT max(attempt),result
                    FROM article_transport_runs WHERE operation=?1 AND action='layout'",
                    params![operation],|r|Ok((r.get(0)?,r.get(1)?))).map_err(sql)?;
                if narrow.0==total {
                    if let Some(raw)=narrow.1 {
                        if let Ok(v)=serde_json::from_str::<Value>(&raw) {
                            let defect_shape=v["status"].as_str()==Some("not_completed")
                                &&v["reason"].as_str()==Some("controls_missing")
                                &&v["phase"].as_str()==Some("cover");
                            if defect_shape&&crop_attribution{allowed=true}
                        }
                    }
                }
            }
            if !allowed{continue}'''
new='''            // 超限例外只补一次:总数恰为 3、且第 3 次留有该缺陷形状——裁切归属
            // 缺陷只解释得通前三次的消耗,补出的第 4 次无论成败都不再借同一形状
            // 续第 5 次（它已是修复版客户端办的,失败是新的真实业务结果）;别的
            // 原单即使形状相同,总数对不上既定消耗事实也不扩。
            let mut allowed=total<3;
            if !allowed&&total==3 {
                let narrow:(i64,Option<String>)=tx.query_row("SELECT attempt,result
                    FROM article_transport_runs WHERE operation=?1 AND action='layout' AND attempt=3",
                    params![operation],|r|Ok((r.get(0)?,r.get(1)?))).map_err(sql)?;
                if narrow.0==3 {
                    if let Some(raw)=narrow.1 {
                        if let Ok(v)=serde_json::from_str::<Value>(&raw) {
                            let defect_shape=v["status"].as_str()==Some("not_completed")
                                &&v["reason"].as_str()==Some("controls_missing")
                                &&v["phase"].as_str()==Some("cover");
                            if defect_shape&&crop_attribution{allowed=true}
                        }
                    }
                }
            }
            if !allowed{continue}'''
assert src.count(old)==1, 'anchor missing: '+str(src.count(old))
src=src.replace(old,new)
open(p,'w',encoding='utf-8',newline='').write(src)
print('narrow pinned to exactly-once')
