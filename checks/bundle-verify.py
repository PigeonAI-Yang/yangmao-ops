bundle = open("dist/assets/index-DlyMCjyo.js", encoding="utf8", errors="replace").read()
tests = [
  ("销账（核实未发出）", "writeoff summary"),
  ("已在平台核实未发出", "confirmation phrase"),
  ("核对原帖", "reconcile preserved"),
  ("全部展开", "collapse feature baseline"),
  ("pagefit-item", "pagefit baseline"),
  ("授权只读续核", "readonly recheck baseline"),
  ("核对正文差异", "diff check baseline"),
]
ok = True
for s, label in tests:
    present = s in bundle
    ok = ok and present
    print(present, label)
print("all present:", ok)
