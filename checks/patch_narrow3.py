p=r'target/article-cover-resume-20261201/backend-source/src/article_transport.rs'
src=open(p,encoding='utf-8').read()
old='''                let narrow:(i64,Option<String>)=tx.query_row("SELECT attempt,result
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
                }'''
new='''                let narrow:Option<(i64,Option<String>)>=tx.query_row("SELECT attempt,result
                    FROM article_transport_runs WHERE operation=?1 AND action='layout' AND attempt=3",
                    params![operation],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql)?;
                if let Some((3,Some(raw)))=narrow {
                    if let Ok(v)=serde_json::from_str::<Value>(&raw) {
                        let defect_shape=v["status"].as_str()==Some("not_completed")
                            &&v["reason"].as_str()==Some("controls_missing")
                            &&v["phase"].as_str()==Some("cover");
                        if defect_shape&&crop_attribution{allowed=true}
                    }
                }'''
assert src.count(old)==1, 'anchor: '+str(src.count(old))
src=src.replace(old,new)
open(p,'w',encoding='utf-8',newline='').write(src)
print('optional fixed')
