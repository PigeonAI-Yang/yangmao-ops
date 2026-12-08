import io
s = io.open(r"J:\PigeonYang\pyaireader\scripts\x_executor_firefox.py", encoding="utf-8").read()
lines = s.split("\n")
# permalink usage / photos / more handling after snapshot — find where permalink_snapshot results consumed
idx = s.find("permalink_snapshot(driver, card)")
while idx >= 0:
    seg = s[idx:idx+1500]
    print("---- usage context ----")
    print(seg[:1500])
    print()
    idx = s.find("permalink_snapshot(driver, card)", idx + 1)
    break
# find normalize def
i2 = s.find("def normalize")
print(repr(s[i2:i2+400]) if i2 >= 0 else "no normalize here")
