path = r"ui/role-work.tsx"
src = open(path, encoding="utf-8").read()

def swap(old, new, count=1):
    global src
    n = src.count(old)
    assert n == count, f"anchor count {n} != {count}: {old[:100]!r}"
    src = src.replace(old, new)

# 1. 类型:ArticleWorkbench 增加 legacy_resume 字段(在 creation 字段前插入)
swap("""  /* creation（候选契约）：建稿账本。planned=已授权观察列表（尚未建稿意图），
   * awaiting_reconciliation=已留意图但结果未核（只能对账），bound=已绑定原草稿。
   * 为空表示从未计划建稿；legacy_reconciliation_required 在 phase 体现。 */
  creation?:{""",
"""  /* legacy_resume（旧草稿续核账本）：原单历史装版待对账时，服务端在原编辑器
   * 只读核回标题/正文块/封面状态与正文图位。expired 或 result_unknown 表示
   * 上一次续核没办成，可由原办理人重新登记；cover_only_available 表示正文逐块
   * 核齐且唯一缺本版审定封面，可沿原 prepare_layout 只补封面。 */
  legacy_resume?:{
    state?:string;operation?:string;expires_at?:string;bound_editor?:string|null;
    recovery?:{observed_at?:string;stop_id?:number}|null;
    readback?:{status?:string;title_matches?:boolean;body_matches?:boolean;
      cover_status?:string;cover_only_available?:boolean}|null;
    transport_result?:{status?:string}|null;
  }|null;
  /* creation（候选契约）：建稿账本。planned=已授权观察列表（尚未建稿意图），
   * awaiting_reconciliation=已留意图但结果未核（只能对账），bound=已绑定原草稿。
   * 为空表示从未计划建稿；legacy_reconciliation_required 在 phase 体现。 */
  creation?:{""")

# 2. phase 标签补充
swap("""  ready_for_browser:"时钟已到点，等待浏览器消费（尚无提交意图，未实发）",
  schedule_blocked:"排期被阻断",
  missed:"已过最终时限未执行，记为错过（重启不补发）",
};""",
"""  ready_for_browser:"时钟已到点，等待浏览器消费（尚无提交意图，未实发）",
  schedule_blocked:"排期被阻断",
  missed:"已过最终时限未执行，记为错过（重启不补发）",
  legacy_readback_in_progress:"旧草稿只读续核办理中",
  legacy_editor_bound_needs_review:"旧草稿已核回，待补装版核对",
};""")

open(path, "w", encoding="utf-8", newline="\n").write(src)
print("types + labels patched")
