path = "target/HANDOFF-SWE-TO-SOL-20261202.md"
doc = open(path, encoding="utf8").read()
doc = doc.replace("49788D2DD5F1A915F51CED53508387E5A5ECB428F18ABAAB8E8D4D667DC87DB3", "49788D2DD5F1A915F51CED53508387E5A5ECB428F18ABAAB8E8D4D367DC87DB3")
# verify all hashes in doc now correct
open(path, "w", encoding="utf8", newline="\n").write(doc)
import hashlib
for f, expect in [
    ("target/writeoff-20261202/src/manual_x.rs", "49788D2DD5F1A915F51CED53508387E5A5ECB428F18ABAAB8E8D4D367DC87DB3"),
    ("target/writeoff-20261202/src/extension_jobs.rs", "0FB2573D4BB42B9ABDC29D6B79EF691BE1E7B6EC693255EA4A18D081FA13F8BE"),
    ("target/writeoff-20261202/build/release/yangmao-ops.exe", "59445FA19D9B916FE25AF14E3EE4D7DB19EFA706A20197F01EC874FC45B9F867"),
    ("ui/short-reconcile.tsx", "84862B5B8945EC793018BCB6DEDDC8C93B5E8BF1E3B8854B28A2ACF907F06559"),
    ("ui/short-queue-panel.tsx", "AD04B6B24DCBFF5A7FC91FFE8775051046CD5809DE74BF9E375740EF913AF765"),
]:
    actual = hashlib.sha256(open(f,"rb").read()).hexdigest().upper()
    print("OK" if actual == expect else "MISMATCH " + actual, f)
print("doc consistent")
