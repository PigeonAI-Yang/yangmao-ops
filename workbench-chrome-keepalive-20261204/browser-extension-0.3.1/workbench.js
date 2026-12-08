const service = "/api/browser-extension/jobs";
const byId = id => document.getElementById(id);
const stateNames = {
  queued:"已放行入队，待到点",preparing:"正在办理",prepared:"已预填，未提交",
  confirmed:"已核对原帖",unknown:"结果待核，只对账",not_submitted:"未提交",access_stop:"访问暂停",
};
let extension=null, requiredProtocol=null, connected=false, busy=false;
let terminalNext=null;
const message = text => { byId("result").textContent=text; };
function connection(){
  connected=Boolean(extension?.version&&requiredProtocol&&extension.protocol===requiredProtocol);
  byId("connection").textContent=connected?`工作台扩展已连接：${extension.version}（${extension.protocol}）。到点业务由扩展自动办理，本页关闭不影响。`:
    extension?.version?`扩展版本 ${extension.version}（${extension.protocol}）与工作台协议 ${requiredProtocol||"读取中"} 不一致，请重新加载扩展。`:
    "等待扩展版本握手；首次升级请在 Chrome 扩展管理页重载原扩展。";
  byId("reload-extension").disabled=!extension?.version||busy||Boolean(extension.busy);
  const pairing=byId("pairing"),pairButton=byId("pair-extension");
  if(extension?.version){
    pairing.textContent=extension.paired?
      "本机配对已建立：扩展可自动接单办理。":"本机未配对：扩展无法自动接单，只能在本页手动触发。配对一次即可，结果持久保存。";
    if(extension.poll){
      pairing.textContent+=extension.poll.error?
        ` 最近一次心跳失败（${extension.poll.at}）：${extension.poll.error}`:
        ` 最近一次心跳正常（${extension.poll.at}）。`;
    }
    pairButton.hidden=false;
    pairButton.disabled=!extension.version||busy||Boolean(extension.busy);
    pairButton.textContent=extension.paired?"重新配对（轮换令牌）":"为本机自动接单配对扩展";
  }else{
    pairing.textContent="";pairButton.hidden=true;
  }
  byId("probe-run").disabled=!connected||busy||Boolean(extension?.busy);
}
async function api(payload){
  const r=await fetch(service,payload?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)}:{cache:"no-store"});
  const data=await r.json();
  if(!r.ok)throw Error(data.error||"工作台未处理这个请求");
  return data;
}
function run(job,permalink){
  if(busy||!connected)return;
  busy=true;
  connection();
  message(permalink?"正在读取已有原帖，不会再次提交。":"已交扩展办理。请保留此标签和新开的业务标签。");
  window.postMessage({type:"ym-extension-work",id:job.id,permalink},location.origin);
  void refresh();
}
function show(node,text){const pre=document.createElement("pre");pre.textContent=text;node.append(pre);}

function jobSection(job){
  const section=document.createElement("section");
  const title=document.createElement("h3");
  title.textContent=`#${job.id} · ${stateNames[job.state]||job.state} · ${job.purpose} · ${job.engine}`;
  section.append(title);
  const times=document.createElement("p");
  times.textContent=`到点 ${job.due_at||"立即"} · 截止 ${job.deadline}${job.intent_at?` · 提交意图 ${job.intent_at}`:""}`;
  section.append(times);
  if(job.retry_at)section.append(Object.assign(document.createElement("p"),
    {textContent:job.retry_fired_at?`只读重试已于 ${job.retry_fired_at} 发起`:`只读重试安排在 ${job.retry_at}`}));
  if(job.receipt)show(section,JSON.stringify(job.receipt,null,2));
  if(job.state==="queued"){
    const dueReady=!job.due_at||Date.parse(job.due_at)<=Date.now();
    if(dueReady){
      const button=document.createElement("button");
      button.type="button";button.disabled=!connected||busy;
      button.textContent="立即办理";
      button.onclick=()=>run(job);
      section.append(button);
    }else{
      section.append(Object.assign(document.createElement("p"),
        {textContent:"未到点。扩展会在到点后自动接单办理，本页可以关闭；浏览器整体关闭则本单按未提交过期处理。"}));
    }
    }else if(job.state==="unknown"){
    const form=document.createElement("form");
    const url=document.createElement("input");
    url.type="url";url.required=true;url.placeholder="https://x.com/ymtuanlive/status/…";
    url.setAttribute("aria-label","原帖永久链接");
    if(job.receipt?.permalink)url.value=job.receipt.permalink;
    const button=document.createElement("button");
    button.textContent="只核原帖";button.disabled=!connected||busy;
    form.append(url,button);
    form.onsubmit=ev=>{ev.preventDefault();run(job,url.value);};
    section.append(form);
  }
  return section;
}

// 终态分页:点「翻看更早终态」按游标追加一页,不影响上方在途单。
async function loadTerminal(cursor){
  const more=byId("more-terminal");
  more.disabled=true;
  try{
    const r=await fetch(service+`?terminal_after=${cursor}`,{cache:"no-store"});
    const data=await r.json();
    if(!r.ok)throw Error(data.error||"工作台未处理这个请求");
    const viewer=byId("jobs");
    for(const job of data.terminal||[])viewer.append(jobSection(job));
    terminalNext=data.terminal_next_after||null;
    more.hidden=!terminalNext;
  }catch(error){message(error.message);}
  finally{more.disabled=false;}
}

async function refresh(){
  try{
    const {jobs,terminal,grantable,extension_protocol,terminal_next_after,channel_enabled}=await api();
    terminalNext=terminal_next_after||null;
    requiredProtocol=extension_protocol;
    connection();

    const pool=byId("grantable");
    pool.replaceChildren();
    if(channel_enabled===false)pool.append(Object.assign(document.createElement("p"),
      {textContent:"短帖投递开关当前暂停：不会派发、领取或提交任何单；排队单原样保留，暂停期间过窗的由工作台照常结算，不会补发。开关在任务时钟页管理。"}));
    for(const g of grantable||[]){
      const card=document.createElement("section");
      const head=document.createElement("h3");
      head.textContent=`${g.day} #${g.task} · rev${g.revision} · ${g.actor}`;
      card.append(head);
      const gate=g.schedule_authorization;
      const line=document.createElement("p");
      if(g.already_granted){
        line.textContent="本版已入队，见下方办理单。";
      }else if(g.target_elapsed_unqueued){
        line.textContent=`已放行，未入队，目标时间已过（${gate?.target_at}）。如需现在发布，请重新确认时间后入队；不会自动补发。`;
      }else if(gate?.state==="authorized"){
        line.textContent=`已放行排期（目标 ${gate.target_at}），未入队。`;
      }else if(gate){
        line.textContent=`放行状态：${gate.state}。`;
      }else{
        line.textContent="本版尚无放行排期，请先在工作台授权。";
      }
      card.append(line);
      show(card,`标题：${g.title}\n正文：\n${g.body}\n配图：${g.has_media?"有":"无"}`);
      if(!g.already_granted&&gate?.state==="authorized"&&!g.target_elapsed_unqueued&&connected){
        const form=document.createElement("form");
        const cutoff=document.createElement("input");
        cutoff.type="datetime-local";cutoff.setAttribute("aria-label","执行截止时刻");
        // 到点只能取放行授权的目标时间,不由办理人填写;截止默认到点后一小时,
        // 可在两小时内调整。已过期目标的放行不提供表单,需在工作台重新授权。
        try{
          const target=new Date(gate.target_at);
          const pad=n=>String(n).padStart(2,"0");
          const local=d=>`${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
          cutoff.value=local(new Date(target.getTime()+3600e3));
        }catch{}
        const confirm=document.createElement("input");
        confirm.type="checkbox";confirm.required=true;
        const label=document.createElement("label");
        label.append(confirm,document.createTextNode(" 我确认放行本版正文与审定图，单次办理，遇停即停。"));
        const button=document.createElement("button");
        button.disabled=busy;
        button.textContent="放行入队";
        form.append(document.createTextNode(`到点按放行目标 ${gate.target_at}，执行截止 `),cutoff,label,button);
        form.onsubmit=async ev=>{
          ev.preventDefault();
          if(busy)return;
          busy=true;button.disabled=true;
          try{
            const payload={action:"grant",purpose:"publish",day:g.day,task:g.task,confirmed:confirm.checked};
            if(cutoff.value)payload.deadline=new Date(cutoff.value).toISOString();
            await api(payload);
            message(`#${g.task} 已入队。`);
          }catch(error){message(error.message);}
          finally{busy=false;void refresh();}
        };
        card.append(form);
      }
      pool.append(card);
    }
    if(!(grantable||[]).length)pool.append(document.createTextNode("当前没有已领取且稿图齐备的发布单。"));

    const viewer=byId("jobs");
    viewer.replaceChildren();
    // 服务端按「在途在前、终态在后」返回:在途单(含待核)永远全量,
    // 终态单分页翻看,游标 terminal_next_after。
    for(const job of jobs)viewer.append(jobSection(job));
    for(const job of terminal||[])viewer.append(jobSection(job));
    const more=byId("more-terminal");
    more.hidden=!terminalNext;
    more.onclick=()=>{if(terminalNext)void loadTerminal(terminalNext);};

  }catch(error){message(error.message);}
}
window.addEventListener("message",event=>{
  if(event.origin!==location.origin||event.source!==window)return;
  if(event.data?.type==="ym-extension-ready"){
    extension=event.data;connection();void refresh();
    const old=sessionStorage.getItem("ym-reload-from");
    if(old&&event.data.version){
      sessionStorage.removeItem("ym-reload-from");
      message(old===event.data.version?`扩展已重载，当前版本仍为 ${old}。`:`已重新连接：${old} → ${event.data.version}。`);
    }
  }
  if(event.data?.type==="ym-extension-result"){
    busy=false;message(event.data.error||stateNames[event.data.state]||"查看下方回执。");void refresh();
  }
  if(event.data?.type==="ym-extension-maintenance"){
    if(event.data.reloadRequested){
      sessionStorage.setItem("ym-reload-from",event.data.version);
      message("扩展正在重载，重新连接后显示实际版本。");
      setTimeout(()=>location.reload(),1600);
    }else{busy=false;message(event.data.error||"没有收到重载回执");void refresh();}
  }
  if(event.data?.type==="ym-extension-pair-result"){
    if(event.data.error){
      message(`配对失败：${event.data.error}`);
    }else{
      extension={...extension,paired:true};connection();
      message("本机配对已建立。扩展现在可以自动接单。");
    }
  }
  if(event.data?.type==="ym-extension-probe-result"){
    probing=false;connection();
    const out=event.data;
    byId("probe-result").textContent=out.error?`验证未能运行：${out.error}`:
      out.ok?`通过：${out.chars} 字逐字校验全部相符，草稿已清空关闭。`:
      `未通过：${out.reason||"未知原因"}${out.stage?`（阶段 ${out.stage}）`:""}，输入停在第 ${out.typed_chars??"?"} 字，失败标签已保留现场。`+
      (out.got!==undefined?`\n编辑器实际内容（截取）：${typeof out.got==="string"?JSON.stringify(out.got).slice(0,300):out.got}`:"");
  }
});
byId("refresh").onclick=()=>void refresh();
byId("reload-extension").onclick=()=>{
  if(busy||!extension?.version)return;
  busy=true;connection();
  window.postMessage({type:"ym-extension-reload"},location.origin);
};
byId("pair-extension").onclick=()=>{
  if(busy||!extension?.version)return;
  message("正在配对…");
  window.postMessage({type:"ym-extension-pair"},location.origin);
};
let probing=false;
byId("probe-form").onsubmit=ev=>{
  ev.preventDefault();
  if(probing||busy||!connected)return;
  const text=byId("probe-text").value;
  if(![...text].length)return;
  probing=true;connection();
  byId("probe-result").textContent="正在新开撰写框逐字输入，请观察新标签…";
  window.postMessage({type:"ym-extension-probe",text},location.origin);
};
window.postMessage({type:"ym-extension-hello"},location.origin);
void refresh();
