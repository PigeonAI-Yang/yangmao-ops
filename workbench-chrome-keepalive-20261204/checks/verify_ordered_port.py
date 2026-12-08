import io
src = io.open("target/ordered-ext-candidate-20261201/browser-extension/background.js", encoding="utf-8").read()
checks = [
    ("isOrdered uses schema v2", 'p.schema==="x_short_media_v2"' in src),
    ("capability declared", "ordered_media:true" in src),
    ("orderedObserve uses canSubmitOrdered", "canSubmitOrdered(orderedVerdict,orderedApproved.length)" in src),
    ("reconcile proven ids from job", "job.ordered_proven_ids" in src),
    ("decidePublicOrder invoked", "decidePublicOrder(publicPost.media_items" in src),
    ("confirmed carries proof", 'media_order_proof:"stable_media_ids"' in src),
    ("mediaIdOf present in inspect", "const mediaIdOf=img=>" in src),
    ("collectOrderedTiles present", "const collectOrderedTiles=async()=>" in src),
    ("ordered upload branch present", 'reason:"original_files_not_bound"' in src),
    ("act snapshot compare", "expected.orderedSnapshot.every" in src),
    ("tiles in final return", "orderedTiles,orderedReady:orderedOk" in src),
    ("budget freshness refresh", "evidence=buildOrderedEvidence();" in src),
    ("rebind unsupported", "ordered_media_rebind_unsupported" in src),
    ("sourceMediaList sha check", "有序审定原图指纹或类型不符" in src),
    ("v1 path preserved: single upload", 'kind:"single_original_upload"' in src),
    ("v1 path preserved: text_only", 'kind:"text_only"' in src),
]
bad = [name for name, ok in checks if not ok]
for name, ok in checks:
    print(("PASS" if ok else "FAIL"), name)
print()
# duplicate-definition scan
import re
for sym in ["mediaIdOf", "collectOrderedTiles", "sourceMediaList", "orderedEvaluate", "buildOrderedEvidence"]:
    n = len(re.findall(re.escape(sym)+r"\s*=", src)) + len(re.findall(r"function\s+"+re.escape(sym), src))
    print("defs of %s: %d" % (sym, n))
print()
print("FAIL" if bad else "all structural checks pass")
