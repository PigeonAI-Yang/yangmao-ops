import io
io.open(r'J:\PigeonYang\yangmao-ops\checks\trun.js','w',encoding='utf-8').write(
'const m=require("./tmod.js");\nconsole.log("file-runner keys:",Object.keys(m),"same as T:",m===globalThis.T);\n')
