p=r'J:\PigeonYang\yangmao-ops\checks\edit_transport_js.py'
src=open(p,encoding='utf-8').read()
old='rep(' + chr(39)*3 + '    function create({engine, version, pairingToken, stops, waiting, reloading}) {\n      let busy = false;'
new='rep(' + chr(39)*3 + '  function create({engine, version, pairingToken, stops, waiting, reloading}) {\n    let busy = false;'
assert src.count(old)==1
src=src.replace(old,new)
# the replacement payload inside also used 4-space indentation for its inserted lines; inspect and fix
old2='  function create({engine, version, pairingToken, stops, waiting, reloading}) {\n    let busy = false;\n' + chr(39)*3 + ",'''    function create({engine, version, pairingToken, stops, waiting, reloading}) {\n      let busy = false;\n      //"
print('check new payload shape present:',old2 in src)
open(p,'w',encoding='utf-8',newline='\n').write(src)
print('script patched')
