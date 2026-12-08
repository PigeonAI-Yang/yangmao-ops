p=r'target/article-cover-resume-20261201/backend-source/src/article_transport.rs'
src=open(p,encoding='utf-8').read()

old='''            let (total,inflight,retryable_finished)=stats;
            // 有在办尝试不并发;只有已完成的尝试全是预备失败、且总数不到两次
            // 才续派。重派只交给声明会回传 attempt 的客户端:旧客户端领了
            // 第二次尝试却无法指认回执归属,等于让执行面失联。
            if inflight>0||total>=3||retryable_finished!=total||!attempt_echo||!pending_reconcile{continue}
            attempt=total+1;'''
new='''            let (total,inflight,retryable_finished)=stats;
            // 有在办尝试不并发;只有已完成的尝试全是预备失败才能续派。
            // 常规上限三次。唯一的超限例外是最窄的原单恢复:上一次（即最新）
            // 尝试留有 phase=cover + controls_missing 的实况——那是裁切归属
            // 缺陷把写链掐死在裁切等待阶段的唯一形状（裁切弹窗遮蔽底层编辑器,
            // read 只能报 controls_missing）。该缺陷已修,同 operation 给声明
            // crop_attribution 的修复版客户端再领一次;客户端先按现有逻辑实读
            // 当前草稿,槽里有图不重传、空槽才续。其他原单、其他失败形状一律
            // 不扩次数。重派只交给能回传 attempt 指认归属的客户端。
            if inflight>0||retryable_finished!=total||!attempt_echo||!pending_reconcile{continue}
            let allowed=total<3;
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
            if !allowed{continue}
            attempt=total+1;'''
assert src.count(old)==1, 'narrow branch anchor missing'
src=src.replace(old,new)

# derive signature + caller: crop_attribution capability
old2='fn derive(tx:&Connection,at:&str,legacy_reader:bool,attempt_echo:bool,pending_reconcile:bool)->ApiResult<Option<Value>>{'
assert src.count(old2)==1
src=src.replace(old2,'fn derive(tx:&Connection,at:&str,legacy_reader:bool,attempt_echo:bool,pending_reconcile:bool,crop_attribution:bool)->ApiResult<Option<Value>>{')
old3='match derive(&tx,&at,v["legacy_readback"]==true,v["attempt_echo"]==true,v["pending_reconcile"]==true)?{'
assert src.count(old3)==1
src=src.replace(old3,'match derive(&tx,&at,v["legacy_readback"]==true,v["attempt_echo"]==true,v["pending_reconcile"]==true,v["crop_attribution"]==true)?{')

open(p,'w',encoding='utf-8',newline='').write(src)
print('narrow branch added')
