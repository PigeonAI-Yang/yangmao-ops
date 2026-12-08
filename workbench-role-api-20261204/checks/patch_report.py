path = r"target/article-transport-schema-45692e71-candidate/backend-source/src/article_transport.rs"
src = open(path, encoding="utf-8").read()
old = """            let task_id=v["task"].as_i64().ok_or_else(||no("回执缺原单号"))?;
            if !operation_belongs(&tx,operation,task_id)?{return Err(no("回执操作号未唯一归属此原单"));}
            let run:Option<Option<String>>=tx.query_row(
                "SELECT result FROM article_transport_runs WHERE operation=?1 AND action=?2",
                params![operation,act],|r|r.get(0)).optional().map_err(sql)?;
            let Some(prior)=run else{return Err(no("该动作未曾派发,回执拒收"))};"""
new = """            let task_id=v["task"].as_i64().ok_or_else(||no("回执缺原单号"))?;
            if !operation_belongs(&tx,operation,task_id)?{return Err(no("回执操作号未唯一归属此原单"));}
            let run:Option<(Option<i64>,Option<String>)>=tx.query_row(
                "SELECT task,result FROM article_transport_runs WHERE operation=?1 AND action=?2",
                params![operation,act],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql)?;
            let Some((run_task,prior))=run else{return Err(no("该动作未曾派发,回执拒收"))};
            if run_task!=Some(task_id){return Err(no("回执的原单编号与派发不符"))}"""
n = src.count(old)
assert n == 1, f"anchor count {n}"
src = src.replace(old, new)
open(path, "w", encoding="utf-8", newline="\n").write(src)
print("report task check restored")
