import io
p = r"J:\PigeonYang\yangmao-ops\browser-extension-tabs\x-list-transport.js"
s = io.open(p, encoding="utf-8").read()

a1 = "      let settledClose = false, settled = false, captureSettled = false;\n      try {\n        const result = await call(token,{action:\"finish\",id:job.id,lease,...finish});\n        settled = result && result.ok === true && !result.idempotent;\n        const receipt = settled && result.receipt;"
b1 = "      let settledClose = false, settled = false, captureSettled = false, receipt = null;\n      try {\n        const result = await call(token,{action:\"finish\",id:job.id,lease,...finish});\n        settled = result && result.ok === true && !result.idempotent;\n        receipt = settled && result.receipt;"
assert s.count(a1) == 1, "anchor1 missing"
s = s.replace(a1, b1)

a2 = "              const isStop=finish?.outcome===\"stop\";\n              if(settled&&!isStop){"
b2 = "              // 停点判定以服务端记账票据为准:outcome 是 capture 但票据\n              // 记了访问停点(如分页限流收尾)或账户范围停点的,同样是取证\n              // 现场,不能被降级关闭——已验证矩阵按票据说话,不只看本端结局。\n              const receiptStop=Boolean(settled&&receipt&&(receipt.stop_scope===\"account\"||accessReasons.has(receipt.stop)));\n              const isStop=finish?.outcome===\"stop\"||receiptStop;\n              if(settled&&!isStop){"
assert s.count(a2) == 1, "anchor2 missing"
s = s.replace(a2, b2)

a3 = "                const reason=settled?`list_${outcome}`:`list_${outcome}_unrecorded`;\n                await tabLedger.retain(tabId,reason,\"evidence\").catch(()=>{});"
b3 = "                const reason=!settled?`list_${outcome}_unrecorded`:\n                  receiptStop&&finish?.outcome!==\"stop\"?`list_${outcome}_access_stop`:`list_${outcome}`;\n                await tabLedger.retain(tabId,reason,\"evidence\").catch(()=>{});"
assert s.count(a3) == 1, "anchor3 missing"
s = s.replace(a3, b3)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("x-list-transport patched ok")
