# -*- coding: utf-8 -*-
import sys
# apply the same rebook patch to the collapse tree so the union file carries both
p=r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rolework-20261201\ui\role-work.tsx"
src=open(p,encoding="utf-8").read()

old='''  /* 核对正文差异：原稿已绑定、上一回执正文不符且尚无差异明细时，原办理人
   * 可点一次重新登记同一只读续核——服务端按新差异取证回执补齐逐块差异。
   * 与首次登记同一接口同一参数，没有任何额外动作权限。 */
  const canPlanDiffCheck=Boolean(
    transport && wb.approval_current===true && chromeOnline && !wb.account_stop
    && wb.phase==="legacy_editor_bound_needs_review"
    && legacyResume?.readback?.body_matches===false
    && !legacyResume.readback.block_diff
    && wb.current_revision!=null && wb.current_fingerprint
  );'''
assert src.count(old)==1, "gate count=%d"%src.count(old)
new='''  /* 重新只读续核：原稿已绑定、上一回执正文不符、且没有进行中的续核时，
   * 原办理人可再登记一次同一只读续核——让已修的比较器重新核回，或补齐
   * 差异取证增强前旧回执缺的逐块明细。已完成的旧回执全部保留在案，
   * 与首次登记同一接口同一参数，没有任何额外动作权限。 */
  const canPlanDiffCheck=Boolean(
    transport && wb.approval_current===true && chromeOnline && !wb.account_stop
    && wb.phase==="legacy_editor_bound_needs_review"
    && legacyState==="bound_needs_review"
    && legacyResume?.readback?.body_matches===false
    && wb.current_revision!=null && wb.current_fingerprint
  );'''
src=src.replace(old,new,1)

oldb='>核对正文差异（重新只读续核）</button>'
assert src.count(oldb)==1, "btn count=%d"%src.count(oldb)
src=src.replace(oldb,'>重新只读续核（核对正文差异）</button>',1)

oldh='''          {legacyResume.readback.body_matches===false&&!legacyResume.readback.block_diff&&
            <li className="dim">上一回执未含逐块差异明细（差异取证增强前的回执）。</li>}'''
assert src.count(oldh)==1, "hint count=%d"%src.count(oldh)
src=src.replace(oldh,'''          {legacyResume.readback.body_matches===false&&!legacyResume.readback.block_diff&&
            <li className="dim">上一回执未含逐块差异明细（差异取证增强前的回执）；登记重新续核后由新回执补齐。</li>}''',1)

# ---------- link_normalized type + display (backend equivalence evidence surfacing) ----------
oldt='''        actual_excerpt?:string;expected_excerpt?:string;
      }[]}|null}|null;'''
assert src.count(oldt)==1, "type count=%d"%src.count(oldt)
src=src.replace(oldt,'''        actual_excerpt?:string;expected_excerpt?:string;
      }[]}|null;
      link_normalized?:{block?:number;marks?:{kind?:string;start?:number;end?:number;href?:string|null}[]}[]|null}|null;''',1)

# display line after the no-diff hint block
anchor_h='''          {legacyResume.readback.body_matches===false&&!legacyResume.readback.block_diff&&
            <li className="dim">上一回执未含逐块差异明细（差异取证增强前的回执）；登记重新续核后由新回执补齐。</li>}'''
assert src.count(anchor_h)==1
src=src.replace(anchor_h,anchor_h+'''
          {!!legacyResume.readback.link_normalized?.length&&legacyResume.readback.link_normalized.map((n,i)=>
            <li key={`ln${i}`} className="dim">第 {n.block??"?"} 块：平台自动附加链接已按等价归一（显示文本与目标一致），不计正文差异{n.marks?.length?`：${n.marks.map(m=>m.href||"?").join("；")}`:""}</li>)}''',1)

open(p,"w",encoding="utf-8",newline="\n").write(src)
print("union patch ok len",len(src))
