import difflib
a = open("target/cto-x-coverage-20261201/source/src/extension_jobs.rs", encoding="utf8").read().splitlines()
b = open("target/follow-request-pacing-20261202/src/extension_jobs.rs", encoding="utf8").read().splitlines()
print("coverage lines:", len(a), "pacing lines:", len(b))
diff = list(difflib.unified_diff(a, b, lineterm="", n=2))
print("diff lines:", len(diff))
for line in diff[:80]:
    print(line[:130])
