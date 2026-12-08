import io
p = r"J:\PigeonYang\yangmao-ops\checks\tab-ledger-check.cjs"
s = io.open(p, encoding="utf-8").read()

a = "      if (target.documentIds && state.docs.size && !state.docs.has(docId)) throw new Error(\"No frame with id in document\");"
b = "      if (target.documentIds && state.strictDocs && !state.docs.has(docId)) throw new Error(\"No frame with id in document\");"
assert s.count(a) == 1, "a"
s = s.replace(a, b)

# 两个新用例开启 strictDocs
a2 = "  const w = makeWorld({ 40: { id: 40, windowId: 1, url: \"https://x.com/compose/post\", incognito: false } });\n  const L = await loadLedger(w);"
b2 = "  const w = makeWorld({ 40: { id: 40, windowId: 1, url: \"https://x.com/compose/post\", incognito: false } });\n  w.state.strictDocs = true;\n  const L = await loadLedger(w);"
assert s.count(a2) == 1, "a2"
s = s.replace(a2, b2)

a3 = "  const w = makeWorld({ 41: { id: 41, windowId: 1, url: permalink, incognito: false } });\n  const L = await loadLedger(w);"
b3 = "  const w = makeWorld({ 41: { id: 41, windowId: 1, url: permalink, incognito: false } });\n  w.state.strictDocs = true;\n  const L = await loadLedger(w);"
assert s.count(a3) == 1, "a3"
s = s.replace(a3, b3)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("strictDocs patched")
