path = "target/writeoff-20261202/src/manual_x.rs"
src = open(path, encoding="utf8").read()
old = '''                  AND NOT EXISTS(SELECT 1 FROM browser_extension_preparation_events e WHERE e.job=j.id AND e.kind='writeoff'))",'''
assert src.count(old) == 1
new = '''                  AND NOT (j.state='not_submitted' AND EXISTS(SELECT 1 FROM browser_extension_preparation_events e WHERE e.job=j.id AND e.kind='writeoff')))",'''
out = src.replace(old, new, 1)
assert out != src
open(path, "w", encoding="utf8", newline="\n").write(out)
print("exemption narrowed to terminal not_submitted")
