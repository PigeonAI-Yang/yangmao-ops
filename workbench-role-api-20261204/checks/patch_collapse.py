# -*- coding: utf-8 -*-
import sys
p=r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rolework-20261201\ui\role-work.tsx"
src=open(p,encoding="utf-8").read()
errors=[]
def need(cond,msg):
    if not cond: errors.append(msg)

# ---------- P8: LongText component before RoleWork ----------
anchor8="export function RoleWork("
need(src.count(anchor8)==1,"anchor8 count %d"%src.count(anchor8))
longtext='''/* 长文本二级折叠（720p 全页压屏）：默认收起并标注字数。
 * 用条件渲染切换——分页重测依赖真实 DOM 增删，不能用 max-height 动画。 */
function LongText({text,threshold=200}:{text:string;threshold?:number}){
  const [open,setOpen]=useState(false);
  if(text.length<=threshold)return <p style={{whiteSpace:"pre-wrap"}}>{text}</p>;
  return <div>
    <p style={{whiteSpace:"pre-wrap"}}>{open?text:`${text.slice(0,120)}…`}</p>
    <button type="button" onClick={()=>setOpen(!open)}>{open?"收起":`全文 ${text.length} 字 · 展开`}</button>
  </div>;
}
'''
src=src.replace(anchor8,longtext+anchor8,1)

# ---------- P3: requestedTask ----------
anchor3='  const relationshipFilter=requestedRelationship==="follow_candidate"||requestedRelationship==="unfollow_review"?requestedRelationship:null;'
need(src.count(anchor3)==1,"anchor3 count %d"%src.count(anchor3))
src=src.replace(anchor3,anchor3+"\n  const requestedTask=new URLSearchParams(window.location.search).get(\"task\");",1)

# ---------- P2: openMap state ----------
anchor2='  const [version,setVersion]=useState("");'
need(src.count(anchor2)==1,"anchor2 count %d"%src.count(anchor2))
src=src.replace(anchor2,anchor2+'''
  // 卡片折叠：每张卡的显式操作写进 openMap，优先于默认判定；
  // 批量「全部展开/收起」也只是批量写 override，后写覆盖先写，不做全局状态机。
  const [openMap,setOpenMap]=useState<Record<number,boolean>>({});''',1)

# ---------- P4: bulk buttons in ops-title ----------
anchor4='''      <button type="button" onClick={()=>setAssigning(!assigning)}>{assigning?"收起派单":"派新任务"}</button></div>'''
need(src.count(anchor4)==1,"anchor4 count %d"%src.count(anchor4))
src=src.replace(anchor4,'''      <button type="button" onClick={()=>setOpenMap(m=>{const next={...m};for(const t of tasks){next[t.id]=true}return next})}>全部展开</button>
      <button type="button" onClick={()=>setOpenMap(m=>{const next={...m};for(const t of tasks){next[t.id]=false}return next})}>全部收起</button>
      <button type="button" onClick={()=>setAssigning(!assigning)}>{assigning?"收起派单":"派新任务"}</button></div>''',1)

# ---------- P5: card restructure via index slicing ----------
brief_anchor='      <p>{t.brief}</p>'
need(src.count(brief_anchor)==1,"brief count %d"%src.count(brief_anchor))
brief_i=src.index(brief_anchor)
small_start=src.index('      <small>{t.events.map(',brief_i)
small_end=src.index('</small>',small_start)+len('</small>')
tabs_start=src.index('\n      <div className="tabs">',small_end)
form_end=src.index('      </form>}',tabs_start)+len('      </form>}')

orig_block=src[tabs_start+1:form_end]  # the original tabs+form, no leading newline
# swap actor.trim() conditions to the precomputed me, add the collapse toggle first
new_block=orig_block.replace("actor.trim()","me")
toggle='        <button type="button" onClick={()=>setOpenMap(m=>({...m,[t.id]:!isOpen}))}>{isOpen?"收起卡片":"展开卡片"}</button>\n'
new_block=new_block.replace('      <div className="tabs">\n','      <div className="tabs">\n'+toggle,1)
need(toggle in new_block,"toggle insert failed")

header_calc='''      // 默认展开：需要当前办理人动作的卡（领取/交付或补交/签收按钮对当前角色可用）、
      // 以及深链聚焦的卡（?task= 指定，跨日待办落点必须直接可见）。显式操作覆盖默认。
      const me=actor.trim();
      const cardAction=(t.state==="assigned"&&t.assignee===me)
        ||(canDeliver&&t.assignee===me)
        ||(t.state==="delivered"&&t.recipient===me);
      const deepLinked=requestedTask!=null&&String(t.id)===requestedTask;
      const isOpen=openMap[t.id]??(cardAction||deepLinked);
'''
new_src=(src[:brief_i]
    +header_calc+new_block
    +'\n      {isOpen&&<>\n'
    +src[brief_i:small_end]
    +'\n      </>}'
    +src[form_end:])
src=new_src

# ---------- P6: LongText swaps ----------
a6a='<p style={{whiteSpace:"pre-wrap"}}>{t.result}</p>'
need(src.count(a6a)==1,"a6a count %d"%src.count(a6a))
src=src.replace(a6a,'<LongText text={t.result}/>',1)
a6b='<p style={{whiteSpace:"pre-wrap"}}>{p.result}</p>'
need(src.count(a6b)==1,"a6b count %d"%src.count(a6b))
src=src.replace(a6b,'<LongText text={p.result}/>',1)

if errors:
    print("FAILED:",errors); sys.exit(1)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("collapse patch ok, len",len(src))
