path = "ui/short-reconcile.tsx"
src = open(path, encoding="utf8").read()
old = '''export function ShortWriteoff({id,onSettled}:{id:number;onSettled:()=>void}) {
  const [confirmation,setConfirmation]=useState("");
  const [note,setNote]=useState("");
  const [busy,setBusy]=useState(false);
  const [result,setResult]=useState("");
  const required="已在平台核实未发出";
  async function writeoff() {
    if(busy||confirmation.trim()!==required)return;
    setBusy(true);setResult("");
    try {
      const reply=await jsonRequest<{state?:string;writeoff?:boolean}>("/api/browser-extension/jobs","POST",{
        action:"writeoff",id,actor:"统筹",confirmation:confirmation.trim(),note:note.trim().slice(0,200),
      });'''
assert src.count(old) == 1
new = '''export function ShortWriteoff({id,onSettled}:{id:number;onSettled:()=>void}) {
  const [actor,setActor]=useState("统筹");
  const [confirmation,setConfirmation]=useState("");
  const [note,setNote]=useState("");
  const [busy,setBusy]=useState(false);
  const [result,setResult]=useState("");
  const required="已在平台核实未发出";
  async function writeoff() {
    if(busy||confirmation.trim()!==required||!actor.trim())return;
    setBusy(true);setResult("");
    try {
      const reply=await jsonRequest<{state?:string;writeoff?:boolean}>("/api/browser-extension/jobs","POST",{
        action:"writeoff",id,actor:actor.trim(),confirmation:confirmation.trim(),note:note.trim().slice(0,200),
      });'''
out = src.replace(old, new, 1)
assert out != src

old2 = '''      <label>确认语（照录）<input type="text" required maxLength={16} placeholder={required}'''
assert src.count(old2) == 1
new2 = '''      <label>办理人（须为原单办理人）<input type="text" required maxLength={12}
        value={actor} onChange={event=>setActor(event.target.value)}/></label>
      <label>确认语（照录）<input type="text" required maxLength={16} placeholder={required}'''
out = out.replace(old2, new2, 1)
assert "办理人（须为原单办理人）" in out
open(path, "w", encoding="utf8", newline="\n").write(out)
print("actor field added")
