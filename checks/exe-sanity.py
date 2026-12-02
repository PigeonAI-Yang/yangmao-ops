exe = open("state/runtime/workbench/yangmao-ops.exe","rb").read()
tests = [
    "原单不在待对账状态，或提交回读仍在进行",  # reconcile error, should exist in all builds
    "不能在其他标签或已有停点时重绑配图",
    "短帖投递开关已暂停；不允许点击",
    "原单不在待对账状态",
]
for s in tests:
    print(exe.count(s.encode("utf8")), s[:40])
# also utf-16le in case of wide strings
print("utf16le probe:", exe.count("原单不在待对账状态".encode("utf-16le")))
