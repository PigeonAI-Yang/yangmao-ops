bundle = open("state/runtime/workbench/assets/assets/index-BUiJUGzp.js", encoding="utf8", errors="replace").read()
for s in ["ledger-page", "业务日</th>", "动作日", "台账页", "对象</th>"]:
    print(s in bundle, "|", s)
