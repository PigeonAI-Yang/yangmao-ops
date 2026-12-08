import io
p=r"J:\PigeonYang\yangmao-ops\target\legacy-diff-ui-20261201\ui\role-work.tsx"
data=open(p,"rb").read()
crlf=data.count(b"\r\n"); lf=data.count(b"\n")
print("crlf",crlf,"lf",lf,"len",len(data))
