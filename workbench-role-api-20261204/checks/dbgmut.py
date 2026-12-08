# -*- coding: utf-8 -*-
# replicate the v2 script mutations up to the failure and locate the real positions
src=open(r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-src\ui\role-work.tsx",encoding="utf-8").read()
anchor8="export function RoleWork("
longtext="X"*400
src=src.replace(anchor8,longtext+anchor8,1)
anchor3="  const relationshipFilter=requestedRelationship===\"follow_candidate\"||requestedRelationship===\"unfollow_review\"?requestedRelationship:null;"
src=src.replace(anchor3,anchor3+"\n  const requestedTask=new URLSearchParams(window.location.search).get(\"task\");",1)
anchor2="  const [version,setVersion]=useState(\"\");"
src=src.replace(anchor2,anchor2+"\n  const [openMap,setOpenMap]=useState<Record<number,boolean>>({});",1)
brief_anchor="      <p>{t.brief}</p>"
brief_i=src.index(brief_anchor)
small_start=src.index("      <small>{t.events.map(",brief_i)
small_end=src.index("</small>",small_start)+len("</small>")
print("small_end",small_end)
seg=src[small_end:small_end+200]
print(repr(seg[:150]))
print("tabfind:",src.find("\n      <div className=\"tabs\">",small_end))
