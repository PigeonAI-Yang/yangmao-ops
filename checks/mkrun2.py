import io
io.open(r'J:\PigeonYang\yangmao-ops\checks\trun.cjs','w',encoding='utf-8').write(
'const m=require("./ordered-proof.cjs");\nconsole.log("keys:",Object.keys(m));\nconsole.log("decideOrderedProofs type:",typeof m.decideOrderedProofs);\nconsole.log("decidePublicOrder type:",typeof m.decidePublicOrder);\n')
