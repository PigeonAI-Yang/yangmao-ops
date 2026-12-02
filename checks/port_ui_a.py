import io, sys

path = "target/legacy-diff-ui-20261201/ui/role-work.tsx"
src = io.open(path, encoding="utf-8").read()
fails = []

def rep(old, new, label):
    global src
    n = src.count(old)
    if n != 1:
        fails.append("%s: count %d" % (label, n))
        return
    src = src.replace(old, new, 1)
    print("ok:", label)

# ---------- U1) readback type carries block_diff ----------
rep("""    readback?:{status?:string;title_matches?:boolean;body_matches?:boolean;
      cover_status?:string;cover_only_available?:boolean}|null;""",
    """    readback?:{status?:string;title_matches?:boolean;body_matches?:boolean;
      cover_status?:string;cover_only_available?:boolean;
      block_diff?:{count?:number;first_block?:number|null;blocks?:{
        block:number;actual_kind?:string|null;expected_kind?:string|null;
        actual_len?:number;expected_len?:number;
        text_char_for_char_same?:boolean;first_char_divergence?:number|null;
        actual_marks?:{kind?:string;start?:number;end?:number;href?:string|null}[];
        expected_marks?:{kind?:string;start?:number;end?:number;href?:string|null}[];
        actual_excerpt?:string;expected_excerpt?:string;
      }[]}|null}|null;""",
    "U1 type")

# ---------- U2) canPlanDiffCheck flag ----------
rep("""  const canPlanLegacyReadback=Boolean(
    transport && wb.approval_current===true && chromeOnline && !wb.account_stop
    && (wb.phase==="legacy_reconciliation_required"||wb.phase==="legacy_readback_in_progress")
    && legacyRebookable && wb.current_revision!=null && wb.current_fingerprint
  );""",
    """  const canPlanLegacyReadback=Boolean(
    transport && wb.approval_current===true && chromeOnline && !wb.account_stop
    && (wb.phase==="legacy_reconciliation_required"||wb.phase==="legacy_readback_in_progress")
    && legacyRebookable && wb.current_revision!=null && wb.current_fingerprint
  );
  /* 核对正文差异：原稿已绑定、上一回执正文不符且尚无差异明细时，原办理人
   * 可点一次重新登记同一只读续核——服务端按新差异取证回执补齐逐块差异。
   * 与首次登记同一接口同一参数，没有任何额外动作权限。 */
  const canPlanDiffCheck=Boolean(
    transport && wb.approval_current===true && chromeOnline && !wb.account_stop
    && wb.phase==="legacy_editor_bound_needs_review"
    && legacyResume?.readback?.body_matches===false
    && !legacyResume.readback.block_diff
    && wb.current_revision!=null && wb.current_fingerprint
  );""",
    "U2 diff-check flag")

if fails:
    print("FAILURES:"); [print(" -", f) for f in fails]; sys.exit(1)
io.open(path, "w", encoding="utf-8", newline="\n").write(src)
print("stage A written")
