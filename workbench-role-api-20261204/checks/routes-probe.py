import json, urllib.request, urllib.error
# find how authorize_schedule is posted — inspect manual_x apply routing first
import re
src = open("target/writeoff-20261202/src/main.rs", encoding="utf8").read()
for m in re.finditer(r"route\([^)]*x-handoff[^)]*\)", src):
    print("route:", m.group(0)[:120])
for m in re.finditer(r"route\([^)]*manual[^)]*\)", src):
    print("route:", m.group(0)[:120])
