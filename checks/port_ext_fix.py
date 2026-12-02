import io, sys
path = "target/ordered-ext-candidate-20261201/browser-extension/background.js"
src = io.open(path, encoding="utf-8").read()
old = """    const booked=await finish("confirmed",publicPost);"""
new = """    // 有序多图的确认回执必须带上顺序证明等级:服务端只认 stable_media_ids,
    // 且与提交意图时落库的 attachment 证据逐位独立复核。
    const booked=await finish("confirmed",isOrdered?{...publicPost,media_order_proof:"stable_media_ids"}:publicPost);"""
if src.count(old) != 1:
    print("anchor count", src.count(old)); sys.exit(1)
src = src.replace(old, new, 1)
io.open(path, "w", encoding="utf-8", newline="\n").write(src)
print("ok: confirmed carries media_order_proof")
