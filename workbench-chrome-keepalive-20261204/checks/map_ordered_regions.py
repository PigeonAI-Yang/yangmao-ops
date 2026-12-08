import io
src = io.open("browser-extension-shortmedia/background.js", encoding="utf-8").read().splitlines()
print("total lines:", len(src))
# print key regions
marks = []
for i, l in enumerate(src):
    if any(k in l for k in ["orderedSha","orderedMedia","orderedCount","orderedSent","orderedTiles","orderedVerdict","decideOrderedProofs","canSubmitOrdered","ordered_proven_ids","ordered_original_upload","ordered_media","sourceMediaList","collectOrderedTiles","orderedApproved","isOrdered"]):
        marks.append(i)
# group into regions
regions = []
cur = [marks[0]]
for m in marks[1:]:
    if m - cur[-1] <= 4: cur.append(m)
    else: regions.append(cur); cur=[m]
regions.append(cur)
for r in regions:
    print("region %d-%d (%d marked lines)" % (r[0]+1, r[-1]+1, len(r)))
