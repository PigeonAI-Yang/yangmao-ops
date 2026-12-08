import io
s = io.open(r"J:\PigeonYang\yangmao-ops\src\x_list_handoff.rs", encoding="utf-8").read()
i = s.find('"finish"=>')
print(s[i:i+3400])
