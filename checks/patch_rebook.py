# -*- coding: utf-8 -*-
import sys
p=r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rebook-20261201\ui\role-work.tsx"
src=open(p,encoding="utf-8").read()
errors=[]

# ---------- rebook gate: drop !block_diff, require completed review state ----------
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

# ---------- button label: neutral, covers both diff-completion and plain rebook ----------
oldb='>核对正文差异（重新只读续核）</button>'
assert src.count(oldb)==1, "btn count=%d"%src.count(oldb)
src=src.replace(oldb,'>重新只读续核（核对正文差异）</button>',1)

# ---------- hint text: only meaningful for pre-enhancement receipts; now diff may exist ----------
oldh='''          {legacyResume.readback.body_matches===false&&!legacyResume.readback.block_diff&&
            <li className="dim">上一回执未含逐块差异明细（差异取证增强前的回执）。</li>}'''
assert src.count(oldh)==1, "hint count=%d"%src.count(oldh)
src=src.replace(oldh,'''          {legacyResume.readback.body_matches===false&&!legacyResume.readback.block_diff&&
            <li className="dim">上一回执未含逐块差异明细（差异取证增强前的回执）；登记重新续核后由新回执补齐。</li>}''',1)

open(p,"w",encoding="utf-8",newline="\n").write(src)
print("rebook patch ok len",len(src))
