path = r"target/article-line-3d2f0f28-candidate/backend-source/src/article_workbench.rs"
src = open(path, encoding="utf-8").read()

def swap(old, new, count=1):
    global src
    n = src.count(old)
    assert n == count, f"anchor count {n} != {count}: {old[:90]!r}"
    src = src.replace(old, new)

# delivered/received 放行登记豁免(与 ReadPublic 同性质:都是对账环的一部分)
swap("""        || (state != "claimed"
            && !(matches!(&command, Command::ReadPublic { .. })
                && matches!(state.as_str(), "delivered" | "received")))""",
"""        || (state != "claimed"
            && !(matches!(&command, Command::ReadPublic { .. } | Command::RequestPublicReadback { .. })
                && matches!(state.as_str(), "delivered" | "received")))""")

# 停点豁免:登记本身是纯台账(不触发任何在线动作;派发仍由车道停点闸控制),
# 停点期间人对账需求最高,不该冻结登记
swap("""        Command::RecordStop { .. } | Command::ClaimScheduled { .. }
        | Command::RecordLegacyEditorRecovery { .. } | Command::PlanLegacyReadback { .. }
        | Command::CheckLegacyReadback { .. } | Command::FinishLegacyReadback { .. }
    ) && held_for(&tx, ACCOUNT, LANE)?.is_some()""",
"""        Command::RecordStop { .. } | Command::ClaimScheduled { .. }
        | Command::RecordLegacyEditorRecovery { .. } | Command::PlanLegacyReadback { .. }
        | Command::CheckLegacyReadback { .. } | Command::FinishLegacyReadback { .. }
        | Command::RequestPublicReadback { .. }
    ) && held_for(&tx, ACCOUNT, LANE)?.is_some()""")

open(path, "w", encoding="utf-8", newline="\n").write(src)
print("exemptions patched")
