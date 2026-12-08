import io
s = io.open(r"J:\PigeonYang\yangmao-ops\browser-extension\background.js", encoding="utf-8").read()
i = s.find('const here=await until("identity"')
print(s[max(0,i-1300):i+800])
