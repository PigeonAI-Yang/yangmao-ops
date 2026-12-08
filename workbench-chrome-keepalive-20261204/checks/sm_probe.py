import io
sm = io.open(r"J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js", encoding="utf-8").read()
live = io.open(r"J:\PigeonYang\yangmao-ops\browser-extension\background.js", encoding="utf-8").read()
print("shortmedia bg len:", len(sm), "live bg len:", len(live))
# 多图改动分布在哪些区域:列出 shortmedia 有而 live 没有的关键标识符
for marker in ["decideOrderedProofs", "ordered-proof", "positional_node_continuity", "ordered_media", "mediaItems", "multi_image"]:
    print(marker, "in shortmedia:", marker in sm, "| in live:", marker in live)
