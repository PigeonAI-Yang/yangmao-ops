import io
s = io.open(r"J:\PigeonYang\yangmao-ops\src\x_list_handoff.rs", encoding="utf-8").read()
i = s.find('"visibility"')
print(s[i:i+1800])
print("=====NEXT=====")
i2 = s.find('"next"=>')
print(s[i2:i2+2200])
