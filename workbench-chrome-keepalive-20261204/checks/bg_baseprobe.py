import io
live=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension\background.js',encoding='utf-8').read()
mine=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js',encoding='utf-8').read()
# untouched segments that should appear verbatim in both if base unchanged
probes=[
 'async function typeComposerBody(tabId,body,{stopCheck=()=>null,documentId,identity}){',
 'const listTransport = YangmaoListTransport.create({engine,pairingToken,stops,inspect,waiting,reloading:()=>reloading});',
 'chrome.alarms.create(POLL,{periodInMinutes:0.5});',
 'async function pairingToken(){',
 'async function composerRead(tabId,documentId,identity,phase="read_text"){',
 'if(phase==="identity"||phase==="open_native"){',
 'if(phase==="hint"){',
 'async function pickWindow(workbench){',
 'async function expectComposerText(tabId,want,documentId,identity){',
]
ok=True
for pr in probes:
    a=live.count(pr); b=mine.count(pr)
    print(f'{pr[:60]!r}: live {a}, mine {b}')
    if a!=1 or b!=1: ok=False
# larger untouched blocks
for probe in ['function linkTarget(anchor,allowVisible=false)','const walk=','// Autonomous due-time execution']:
    print(repr(probe),'in live:',probe in live,'in mine:',probe in mine)
print('base consistency probes:', 'OK' if ok else 'MISMATCH')
