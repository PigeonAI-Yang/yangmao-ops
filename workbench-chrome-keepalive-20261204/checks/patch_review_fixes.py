p=r'target/article-pending-reconcile-20261201/extension/articles.js'
src=open(p,encoding='utf-8').read()

# Issue 1: stability re-read must positively prove the empty slot persists.
# cover_known=false means the slot evidence itself vanished (control gone);
# a missing cover image alone never proves an empty slot.
old='''        const stable=again&&!again.observed.cover&&!again.cover_crop_open&&(again.dialogs_open||0)===0&&
          again.observed.title===material.title&&blocksEquivalent(again.observed.blocks,material.blocks);
        if(!stable)failWith("article_layout_cover_state_unproven",again||before,"slot_state_unstable");'''
new='''        const stable=again&&again.cover_known===true&&!again.observed.cover&&!again.cover_crop_open&&
          (again.dialogs_open||0)===0&&
          again.observed.title===material.title&&blocksEquivalent(again.observed.blocks,material.blocks);
        if(!stable)failWith("article_layout_cover_state_unproven",again||before,"slot_state_unstable");'''
assert src.count(old)==1, 'stable anchor missing'
src=src.replace(old,new)
open(p,'w',encoding='utf-8',newline='').write(src)
print('articles.js fixed')

# article-transport.js: declare the reconcile capability
p2=r'target/article-pending-reconcile-20261201/extension/article-transport.js'
src2=open(p2,encoding='utf-8').read()
old2='legacy_readback:true,attempt_echo:true'
assert src2.count(old2)==1, 'capability anchor missing'
src2=src2.replace(old2,'legacy_readback:true,attempt_echo:true,pending_reconcile:true')
open(p2,'w',encoding='utf-8',newline='').write(src2)
print('article-transport.js capability declared')

# article_transport.rs: terminal-reason exclusion + capability gate + bound 3
p3=r'target/article-pending-reconcile-20261201/backend-source/src/article_transport.rs'
src3=open(p3,encoding='utf-8').read()

old3='''            let stats:(i64,i64,i64)=tx.query_row("SELECT count(*),
                coalesce(sum(CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END),0),
                coalesce(sum(CASE WHEN finished_at IS NOT NULL AND json_extract(result,'$.status') IN ('not_completed','transport_failed') THEN 1 ELSE 0 END),0)
                FROM article_transport_runs WHERE operation=?1 AND action='layout'",
                params![operation],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(sql)?;'''
new3='''            // 明确未决或确定性失败的回执不构成续派资格:裁切待决、可见图缺上传
            // 身份链、正文或账本不一致、包/授权无效,自动再派只会消耗派发次数而
            // 不可能自愈,这些情形保留现场待人工裁断。其余预备失败（含效果未知
            // 的历史假死、控件未就位、读取未确认）由客户端按当前编辑器实证裁决。
            let stats:(i64,i64,i64)=tx.query_row("SELECT count(*),
                coalesce(sum(CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END),0),
                coalesce(sum(CASE WHEN finished_at IS NOT NULL AND json_extract(result,'$.status') IN ('not_completed','transport_failed')
                  AND coalesce(json_extract(result,'$.reason'),'') NOT IN (
                    'article_layout_crop_unsettled','article_layout_cover_unaccounted',
                    'article_layout_inline_unaccounted','article_layout_inline_unsettled',
                    'article_layout_journal_inconsistent','article_layout_record_mismatch',
                    'article_text_not_equal','article_layout_material_invalid',
                    'article_layout_read_only_packet','article_grant_identity_invalid',
                    'article_operation_invalid') THEN 1 ELSE 0 END),0)
                FROM article_transport_runs WHERE operation=?1 AND action='layout'",
                params![operation],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(sql)?;'''
assert src3.count(old3)==1, 'stats anchor missing'
src3=src3.replace(old3,new3)

old4='if inflight>0||total>=4||retryable_finished!=total||!attempt_echo{continue}'
new4='if inflight>0||total>=3||retryable_finished!=total||!attempt_echo||!pending_reconcile{continue}'
assert src3.count(old4)==1, 'gate anchor missing'
src3=src3.replace(old4,new4)

# derive signature + caller: thread pending_reconcile capability through
old5='fn derive(tx:&Connection,at:&str,legacy_reader:bool,attempt_echo:bool)->ApiResult<Option<Value>>{'
assert src3.count(old5)==1
src3=src3.replace(old5,'fn derive(tx:&Connection,at:&str,legacy_reader:bool,attempt_echo:bool,pending_reconcile:bool)->ApiResult<Option<Value>>{')
old6='match derive(&tx,&at,v["legacy_readback"]==true,v["attempt_echo"]==true)?{'
assert src3.count(old6)==1
src3=src3.replace(old6,'match derive(&tx,&at,v["legacy_readback"]==true,v["attempt_echo"]==true,v["pending_reconcile"]==true)?{')

open(p3,'w',encoding='utf-8',newline='').write(src3)
print('article_transport.rs fixed')
