# -*- coding: utf-8 -*-
import sys
p=r"J:\PigeonYang\yangmao-ops\target\legacy-diff-capture-20261201\src\article_legacy_readback.rs"
src=open(p,encoding="utf-8").read()
errors=[]

# 1. extend the parent import
old_use='''use super::{event, external_dispatch, held_for, legacy_draft_evidence, media_id, no, owns_layout,
    sql, timestamp, Observation, Pack, ACCOUNT, EDITOR, LANE};'''
assert src.count(old_use)==1, "use count=%d"%src.count(old_use)
new_use='''use super::{blocks_match, event, external_dispatch, held_for, legacy_draft_evidence, link_equivalent_marks,
    media_id, no, owns_layout, sql, timestamp, Observation, Pack, ACCOUNT, EDITOR, LANE};'''
src=src.replace(old_use,new_use,1)

# 2. drop the local copy of link_equivalent_marks (now shared in parent)
start=src.index("\n// 平台附加链接等价：X 编辑器会把正文里的完整裸 URL 自动转成 link 标记，")
end=src.index("\npub(super) fn finish(",start)
removed=src[start:end]
assert "fn link_equivalent_marks" in removed and "fn block_diffs" not in removed, "unexpected removal span"
src=src[:start]+src[end:]

# 3. simplify finish loop to the shared blocks_match
old_loop='''    let mut residual=false;
    let mut normalized:Vec<Value>=Vec::new();
    {
        let a=o.blocks.as_array().cloned().unwrap_or_default();
        let w=material["blocks"].as_array().cloned().unwrap_or_default();
        let total=a.len().max(w.len());
        for i in 0..total {
            match (a.get(i),w.get(i)) {
                (Some(x),Some(y)) if x==y=>{}
                (Some(x),Some(y))=>{
                    match link_equivalent_marks(x,y) {
                        Some(marks) if !marks.is_empty()=>
                            normalized.push(json!({"block":i+1,"marks":marks})),
                        _=>residual=true,
                    }
                }
                _=>residual=true,
            }
        }
    }
    let body_matches=!residual;'''
assert src.count(old_loop)==1, "loop count=%d"%src.count(old_loop)
new_loop='''    let (body_matches,normalized)=blocks_match(&o.blocks,&material["blocks"]);'''
src=src.replace(old_loop,new_loop,1)

# 4. the body_matches comment still makes sense above; keep it (mentions proof.link_normalized)
if errors:
    print("FAILED:",errors); sys.exit(1)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("legacy patch ok len",len(src))
print("remaining link_equivalent_marks refs:",src.count("link_equivalent_marks"))
