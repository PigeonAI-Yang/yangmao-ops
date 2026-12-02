import re
path = "target/HANDOFF-SWE-TO-SOL-20261202.md"
doc = open(path, encoding="utf8").read()
# replace the munged manual_x line with clean one
doc = re.sub(r"- src/manual_x\.rs SHA256 [^\n]*\n", "- src/manual_x.rs SHA256 MANUALXHASH\n", doc, count=1)
doc = doc.replace("MANUALXHASH", "49788D2DD5F1A915F51CED53508387E5A5ECB428F18ABAAB8E8D4D667DC87DB3")
open(path, "w", encoding="utf8", newline="\n").write(doc)
print("fixed")
