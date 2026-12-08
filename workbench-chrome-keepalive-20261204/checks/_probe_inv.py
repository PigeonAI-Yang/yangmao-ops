import io
t=io.open(r"target/cto-slots-release-20261130-1220/pre-multimedia/extension_jobs.rs",encoding="utf-8").read()
lines=t.split("\n")
for i,l in enumerate(lines):
    if "}else if media_shape(&p)==MediaShape::OrderedV2{" in l:
        print("intent evidence region line",i+1)
        print("\n".join(lines[i-3:i+45]))
        break
print("====finish====")
for i,l in enumerate(lines):
    if "match media_shape(&p)" in l:
        print("finish region line",i+1)
        print("\n".join(lines[i-4:i+55]))
        break
