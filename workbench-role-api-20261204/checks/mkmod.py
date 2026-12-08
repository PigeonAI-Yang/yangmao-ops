import io
io.open(r'J:\PigeonYang\yangmao-ops\checks\tmod.js','w',encoding='utf-8').write(
'const api={a:1};\nif(typeof module!=="undefined"&&module.exports)module.exports=api;\nif(typeof globalThis!=="undefined")globalThis.T=api;\n')
