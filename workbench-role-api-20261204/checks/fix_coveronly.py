import sys
p=r"J:\PigeonYang\yangmao-ops\target\article-resume-20261201\extension\articles.js"
src=open(p,encoding="utf-8").read()
orig=src
def rep(old,new,tag):
    global src
    n=src.count(old)
    assert n==1,f"{tag}: expected 1, got {n}"
    src=src.replace(old,new)
    print("ok:",tag)

# ③ coverOnly: a cover already present must reconcile along its recorded
# credential (attachProof with journal), not fail outright. Untracked or
# unproven covers still stop; missing-from-editor saved covers keep the
# original saved_cover_missing outcome. Upload happens only when the slot
# is verifiably empty.
rep('''      if(!material.cover||material.images.length||before.observed.images.length||before.observed.cover||journal.cover)
        fail("legacy_cover_no_longer_proven_missing");''','''      if(!material.cover||material.images.length||before.observed.images.length)
        fail("legacy_cover_no_longer_proven_missing");''',"coveronly-reconcile")

assert src!=orig
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("written, len",len(src))
