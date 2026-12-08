path=r'target/x-thread-transport-20261201/src/x_thread.rs'
src=open(path,encoding='utf-8').read()

# read_view:execution 如实反映传输通道;每份放行投影传输在办派发,
# 办理人能看见机器此刻在哪一步,不用猜。
old='''        "dispatcher":role.dispatcher,"execution":"local_contract_only","online_hold":hold,"releases":releases}),'''
new='''        "dispatcher":role.dispatcher,"execution":"paired_chrome_transport","online_hold":hold,"releases":releases}),'''
assert old in src
src=src.replace(old,new,1)

old2='''        releases.push(json!({"id":id,"revision":rev,"title":title,"current_revision":current,'''
new2='''        // 传输在办投影:同一放行的未完成派发逐行呈现(动作/尝试/下发时刻),
        // 让原岗看见机器此刻办理到哪一步;完结与结果在回执里,不在此投影。
        let inflight_prefix=format!("x-thread:{id}:");
        let mut iq=c.prepare("SELECT operation,action,attempt,offered_at FROM x_thread_transport_runs
            WHERE operation LIKE ?1 || '%' AND finished_at IS NULL ORDER BY offered_at").map_err(sql)?;
        let inflight=iq.query_map([inflight_prefix],|z|Ok(json!({
            "operation":z.get::<_,String>(0)?,"action":z.get::<_,String>(1)?,
            "attempt":z.get::<_,i64>(2)?,"offered_at":z.get::<_,String>(3)?}))).map_err(sql)?
            .collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
        releases.push(json!({"id":id,"revision":rev,"title":title,"current_revision":current,
            "transport_inflight":inflight,'''
assert old2 in src
src=src.replace(old2,new2,1)
open(path,'w',encoding='utf-8').write(src)
print('read_view patched')
