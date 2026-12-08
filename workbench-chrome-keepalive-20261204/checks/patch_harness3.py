import io
p = r"J:\PigeonYang\yangmao-ops\checks\tab-ledger-check.cjs"
s = io.open(p, encoding="utf-8").read()
a = 'await L.open(41, { lane: "short", key: 6, url: permalink, windowId: 1, document_id: "doc-compose-41", retention: "evidence" });'
b = 'await L.open(41, { lane: "short", key: 6, url: permalink, windowId: 1, documentId: "doc-compose-41", retention: "evidence" });'
assert s.count(a) == 1
io.open(p, "w", encoding="utf-8", newline="\n").write(s.replace(a, b))
print("fixed")
