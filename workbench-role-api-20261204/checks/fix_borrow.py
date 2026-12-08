p=r'J:\PigeonYang\yangmao-ops\target\article-resume-20261201\backend-source\src\article_transport.rs'
src=open(p,encoding='utf-8').read()
old='''        let action=job["action"].as_str().unwrap_or("");
        let operation=job["operation"].as_str().unwrap_or("");
        let already_attempted:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
            WHERE operation=?1 AND (action=?2 OR json_extract(result,'$.status')='access_stop'))",
            params![operation,action],|r|r.get(0)).map_err(sql)?;
        let mut attempt:i64=1;'''
new='''        // action/operation 持有为自有副本:后续的派发尝试号要回填进 job,
        // 借用不能横跨那次变更。
        let action=job["action"].as_str().unwrap_or("").to_string();
        let operation=job["operation"].as_str().unwrap_or("").to_string();
        let already_attempted:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
            WHERE operation=?1 AND (action=?2 OR json_extract(result,'$.status')='access_stop'))",
            params![&operation,&action],|r|r.get(0)).map_err(sql)?;
        let attempt:i64;'''
assert src.count(old)==1,src.count(old)
src=src.replace(old,new)
old2='if !operation_belongs(tx,operation,task_id)?{continue;}'
assert src.count(old2)==1
src=src.replace(old2,'if !operation_belongs(tx,&operation,task_id)?{continue;}')
# other params! references inside the derive loop use bare `operation` — find and fix them
lines=src.splitlines()
for i,l in enumerate(lines):
    if 'params![operation]' in l and 'report' not in l:
        pass
open(p,'w',encoding='utf-8',newline='\n').write(src)
print('ok')
