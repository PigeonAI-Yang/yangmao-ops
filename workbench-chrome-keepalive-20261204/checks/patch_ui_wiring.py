path = r"ui/role-work.tsx"
src = open(path, encoding="utf-8").read()

def swap(old, new, count=1):
    global src
    n = src.count(old)
    assert n == count, f"anchor count {n} != {count}: {old[:100]!r}"
    src = src.replace(old, new)

# 3. 组件内 wiring:legacy 变量 + 登记动作 + canPlanLegacy / canPrepareLayout 扩展
swap("""  const canPrepareLayout=Boolean(
    transport && wb.approval_current===true && channelEnabled && chromeOnline
    && !wb.account_stop && wb.editor && wb.phase==="ready_for_layout"
    && wb.current_revision!=null && wb.current_fingerprint
  );""",
"""  const canPrepareLayout=Boolean(
    transport && wb.approval_current===true && channelEnabled && chromeOnline
    && !wb.account_stop && wb.editor && wb.phase==="ready_for_layout"
    && wb.current_revision!=null && wb.current_fingerprint
  );
  /* 旧草稿续核（契约 ARTICLE-TRANSPORT.md / HANDOFF）：
   * 历史装版待对账时,原办理人先登记一次只读续核,Chrome 在同草稿编辑器只读核回。
   * expired/result_unknown/revision_changed 是上一次续核没办成或已过期,允许重登记；
   * 重登记与首次登记同参数幂等——服务端在已有未过期办理时只读回原记录。 */
  const legacyResume=wb.legacy_resume||null;
  const legacyState=legacyResume?.state||"";
  const legacyRebookable=["not_requested","expired","result_unknown","revision_changed",""].includes(legacyState);
  const coverOnlyReady=legacyState==="bound_needs_review"&&legacyResume?.readback?.cover_only_available===true;
  const canPlanLegacyReadback=Boolean(
    transport && wb.approval_current===true && chromeOnline && !wb.account_stop
    && (wb.phase==="legacy_reconciliation_required"||wb.phase==="legacy_readback_in_progress")
    && legacyRebookable && wb.current_revision!=null && wb.current_fingerprint
  );
  /* 补封面装版:续核已证明正文逐块核齐、唯一缺本版审定封面时,同一份 prepare_layout
   * 请求走 legacy_cover_only——只补封面,不进正文输入；服务端仍完整复核版本与指纹。 */
  const canPrepareCoverOnly=Boolean(
    transport && wb.approval_current===true && chromeOnline && !wb.account_stop
    && wb.phase==="legacy_editor_bound_needs_review" && coverOnlyReady
    && wb.current_revision!=null && wb.current_fingerprint
  );
  async function planLegacyReadback(){
    if(!window.confirm(`确认为第 ${wb.current_revision} 版登记旧草稿只读续核？\\nChrome 执行端只读核回标题、正文块、封面与正文图位；不改正文、不上传、不提交。续核窗口约三分钟。`))return;
    await postStep({step:"plan_legacy_readback",revision:wb.current_revision,fingerprint:wb.current_fingerprint});
  }""")

open(path, "w", encoding="utf-8", newline="\n").write(src)
print("wiring patched")
