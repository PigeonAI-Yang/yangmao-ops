path = r"J:\PigeonYang\yangmao-ops\src\extension_jobs.rs"
text = open(path, encoding="utf-8").read().splitlines(keepends=True)
# Replace lines 154..294 (1-based, inclusive) — the diagnostic/resume/regrant/grant
# migration lanes — with the generalized grant branch. Line 295 is "        summary(&tx)?".
head = "".join(text[:153])
tail = "".join(text[294:])
branch = open(r"J:\PigeonYang\yangmao-ops\checks\grant_branch.txt", encoding="utf-8").read()
if not branch.endswith("\n"):
    branch += "\n"
new = head + branch + tail
open(path, "w", encoding="utf-8", newline="").write(new)
print("spliced; new line count", len(new.splitlines()))
