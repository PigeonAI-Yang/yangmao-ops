import io
s = io.open(r"J:\PigeonYang\yangmao-ops\browser-extension-composer\background.js", encoding="utf-8").read()
i = s.find('if(phase==="diagnose")')
print(s[i:i+480])
