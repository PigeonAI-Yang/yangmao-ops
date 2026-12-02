import sys
p=r"J:\PigeonYang\yangmao-ops\target\article-resume-20261201\backend-source\src\article_transport.rs"
src=open(p,encoding="utf-8").read()
orig=src
def rep(old,new,tag):
    global src
    n=src.count(old)
    assert n==1,f"{tag}: expected 1, got {n}"
    src=src.replace(old,new)
    print("ok:",tag)

# ② separate the operation-level access-stop suppression from per-action
# resume eligibility. Any access_stop on this operation (any action) silences
# the whole operation; only then does the per-action branch decide first
# dispatch vs bounded cover-only resume.
rep('''        let already_attempted:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
            WHERE operation=?1 AND (action=?2 OR json_extract(result,'$.status')='access_stop'))",
            params![&operation,&action],|r|r.get(0)).map_err(sql)?;
        let attempt:i64;
        if already_attempted{
            let cover_only_resume=action=="layout"&&job["packet"]["execution"].as_str()==Some("legacy_cover_only");
            if !cover_only_resume{continue}
            let stats:(i64,i64,i64)=tx.query_row("SELECT count(*),''','''        // operation 级停点与续办资格分开查:本 operation 任意动作记过
        // access_stop,整条操作的自动推进就此静默——不把停点藏进单动作
        // 的重复检查里,更不能让「其它动作停过 + 装版上次预备失败」的
        // 组合被误放行。资格判断只在没有任何停点之后才进行。
        let operation_stopped:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
            WHERE operation=?1 AND json_extract(result,'$.status')='access_stop')",
            params![&operation],|r|r.get(0)).map_err(sql)?;
        if operation_stopped{continue}
        let action_attempted:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
            WHERE operation=?1 AND action=?2)",
            params![&operation,&action],|r|r.get(0)).map_err(sql)?;
        let attempt:i64;
        if action_attempted{
            let cover_only_resume=action=="layout"&&job["packet"]["execution"].as_str()==Some("legacy_cover_only");
            if !cover_only_resume{continue}
            let stats:(i64,i64,i64)=tx.query_row("SELECT count(*),''','derive-split')

assert src!=orig
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("written, len",len(src))
