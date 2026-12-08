path = r"target/legacy-readback-tabfix-20261130/article-transport.js"
src = open(path, encoding="utf-8").read()
old = """            const stillOwn=only&&!only.incognito&&Number.isSafeInteger(only.id)&&
              (only.url===waitingPage||only.pendingUrl===waitingPage||
               (only.url===""&&(!only.pendingUrl||only.pendingUrl===waitingPage)));"""
new = """            // 过渡页在 host 权限内,url 全程可见:url 为空/undefined 说明
            // 页面从未提交成功或不可见,两者都不是「仍是本单原页」的证据,
            // 不给豁免。可证身份只有精确地址本身(committed 或 pending)。
            const stillOwn=only&&!only.incognito&&Number.isSafeInteger(only.id)&&
              (only.url===waitingPage||only.pendingUrl===waitingPage);"""
n = src.count(old)
assert n == 1, f"anchor {n}"
src = src.replace(old, new)
open(path, "w", encoding="utf-8", newline="\n").write(src)
print("no-invisibility-exemption fix applied")
