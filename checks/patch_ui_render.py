path = r"ui/role-work.tsx"
src = open(path, encoding="utf-8").read()

def swap(old, new, count=1):
    global src
    n = src.count(old)
    assert n == count, f"anchor count {n} != {count}: {old[:100]!r}"
    src = src.replace(old, new)

# 4. 渲染:在准备装版按钮块之后插入 legacy 面板与入口
swap("""    {canPrepareLayout&&<div className="tabs">
      <button type="button" disabled={busy||!actor.trim()} onClick={()=>void prepareLayout()}>准备装版（领取本版装版办理）</button>
    </div>}""",
"""    {canPrepareLayout&&<div className="tabs">
      <button type="button" disabled={busy||!actor.trim()} onClick={()=>void prepareLayout()}>准备装版（领取本版装版办理）</button>
    </div>}
    {legacyResume&&legacyResume.state!=="not_requested"&&<div className="previous-review">
      <h3>旧草稿续核</h3>
      <ul className="wb-steps">
        {legacyResume.recovery&&<li>编辑器恢复观察：{bj(legacyResume.recovery.observed_at)}（停点 #{legacyResume.recovery.stop_id} 已按原账归档）</li>}
        <li>续核状态：{
          legacyState==="queued"?"已登记，等待 Chrome 领取（只读，不改正文）":
          legacyState==="reading"?"Chrome 正在只读核对":
          legacyState==="bound_needs_review"?"已核回，待补装版核对":
          legacyState==="layout_verified"?"正文与媒体全部核齐":
          legacyState==="expired"?"上一次登记已过续核窗口，未办成":
          legacyState==="result_unknown"?"续核结果未知，保留原登记不重派":
          legacyState==="revision_changed"?"审定稿已改版，原续核作废":
          legacyState||"未登记"}</li>
        {legacyResume.expires_at&&["queued","reading"].includes(legacyState)&&<li>续核窗口截止：{bj(legacyResume.expires_at)}</li>}
        {legacyResume.readback&&<>
          <li>标题核对：{legacyResume.readback.title_matches===true?"一致":legacyResume.readback.title_matches===false?"不符":"未核"}</li>
          <li>正文逐块核对：{legacyResume.readback.body_matches===true?"一致":legacyResume.readback.body_matches===false?"不符":"未核"}</li>
          <li>封面状态：{
            legacyResume.readback.cover_status==="matched"?"已核":
            legacyResume.readback.cover_status==="missing"?"明确缺失":
            legacyResume.readback.cover_status==="unexpected"?"出现未经审定的封面":
            legacyResume.readback.cover_status==="visible_identity_unconfirmed"?"有图但身份未核":
            legacyResume.readback.cover_status||"未确认"}</li>
          {legacyResume.readback.cover_only_available===true&&<li>正文逐块核齐且唯一缺本版审定封面——可沿原装版办理只补封面。</li>}
        </>}
        {legacyResume.transport_result&&<li>传输回执：{legacyResume.transport_result.status||"已回执"}</li>}
      </ul>
    </div>}
    {canPlanLegacyReadback&&<div className="tabs">
      <button type="button" disabled={busy||!actor.trim()} onClick={()=>void planLegacyReadback()}>登记旧草稿只读续核</button>
    </div>}
    {canPrepareCoverOnly&&<div className="tabs">
      <button type="button" disabled={busy||!actor.trim()} onClick={()=>void prepareLayout()}>补装封面（仅补本版审定封面，不进正文）</button>
    </div>}""")

open(path, "w", encoding="utf-8", newline="\n").write(src)
print("render patched")
