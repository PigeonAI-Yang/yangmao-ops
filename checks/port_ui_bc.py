# -*- coding: utf-8 -*-
import sys
p=r"J:\PigeonYang\yangmao-ops\target\legacy-diff-ui-20261201\ui\role-work.tsx"
src=open(p,encoding="utf-8").read()
errors=[]

# ---------- stage B: block_diff rendering after the body-compare line ----------
anchor_b='          <li>正文逐块核对：{legacyResume.readback.body_matches===true?"一致":legacyResume.readback.body_matches===false?"不符":"未核"}</li>\n'
assert src.count(anchor_b)==1, "anchor_b count=%d"%src.count(anchor_b)

insert_b='''          {legacyResume.readback.block_diff&&(legacyResume.readback.block_diff.blocks?.length?<>
            <li>逐块差异：共 {legacyResume.readback.block_diff.count??"?"} 块，首处在第 {legacyResume.readback.block_diff.first_block??"?"} 块</li>
            {legacyResume.readback.block_diff.blocks.map(d=><li key={d.block}>
              第 {d.block} 块 · 类型 实读 {d.actual_kind??"?"} / 审定 {d.expected_kind??"?"}
              · 长度 {d.actual_len??"?"}/{d.expected_len??"?"}
              {d.text_char_for_char_same===false&&<> · 第 {d.first_char_divergence??"?"} 字起分歧</>}
              {d.text_char_for_char_same===true&&<> · 文本逐字相同，差异仅在标记明细</>}
              <br/><span className="dim">实读摘录：{d.actual_excerpt||"（空）"}</span>
              <br/><span className="dim">审定摘录：{d.expected_excerpt||"（空）"}</span>
              {d.actual_marks?.length?<><br/><span className="dim">实读标记：{d.actual_marks.map(m=>`${m.kind??"?"}[${m.start??"?"},${m.end??"?"}]${m.href?` ${m.href}`:""}`).join("；")}</span></>:""}
              {d.expected_marks?.length?<><br/><span className="dim">审定标记：{d.expected_marks.map(m=>`${m.kind??"?"}[${m.start??"?"},${m.end??"?"}]${m.href?` ${m.href}`:""}`).join("；")}</span></>:""}
            </li>)}
          </>:<li>逐块差异：无差异块明细（计数 {legacyResume.readback.block_diff.count??0}）</li>)}
          {legacyResume.readback.body_matches===false&&!legacyResume.readback.block_diff&&
            <li className="dim">上一回执未含逐块差异明细（差异取证增强前的回执）。</li>}
'''

src=src.replace(anchor_b,anchor_b+insert_b,1)
if insert_b not in src: errors.append("stage B insert missing")

# ---------- stage C: button after canPlanLegacyReadback block ----------
anchor_c='''    {canPlanLegacyReadback&&<div className="tabs">
      <button type="button" disabled={busy||!actor.trim()} onClick={()=>void planLegacyReadback()}>登记旧草稿只读续核</button>
    </div>}
'''
assert src.count(anchor_c)==1, "anchor_c count=%d"%src.count(anchor_c)

insert_c='''    {canPlanDiffCheck&&<div className="tabs">
      <button type="button" disabled={busy||!actor.trim()} onClick={()=>void planLegacyReadback()}>核对正文差异（重新只读续核）</button>
    </div>}
'''
src=src.replace(anchor_c,anchor_c+insert_c,1)
if insert_c not in src: errors.append("stage C insert missing")

if errors:
    print("FAILED:",errors); sys.exit(1)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("ok len",len(src))
