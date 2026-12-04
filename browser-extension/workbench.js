// 放行、入队、办理、对账仍在原业务页。
const service = "/api/browser-extension/jobs";
const byId = id => document.getElementById(id);
let extension=null, requiredProtocol=null, connected=false, busy=false;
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
      "本机配对已建立：扩展可自动接单办理。":"本机未配对：扩展无法自动接单。配对一次即可，结果持久保存。";
    if(extension.poll){
      pairing.textContent+=extension.poll.error?
        ` 最近一次心跳失败（${extension.poll.at}）：${extension.poll.error}`:
        ` 最近一次心跳正常（${extension.poll.at}）。`;
    }
    if(extension.busy)pairing.textContent+=" 扩展正在办理任务。";
    pairButton.hidden=false;
    pairButton.disabled=!extension.version||busy||Boolean(extension.busy);
    pairButton.textContent=extension.paired?"重新配对（轮换令牌）":"为本机自动接单配对扩展";
  }else{
    pairing.textContent="";pairButton.hidden=true;
  }
}
async function refresh(){
  try{
    const r=await fetch(service,{cache:"no-store"});
    const data=await r.json();
    if(!r.ok)throw Error(data.error||"工作台未处理这个请求");
    requiredProtocol=data.extension_protocol;
    connection();
    byId("channel").textContent=data.channel_enabled===false?
      "短帖投递开关当前暂停：不会派发、领取或提交任何单；排队单原样保留，暂停期间过窗的由工作台照常结算，不会补发。开关在任务时钟页管理。":
      data.channel_enabled===true?"短帖投递开关开启：到点业务由服务端时钟派发给已配对扩展。":"";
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
});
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
window.postMessage({type:"ym-extension-hello"},location.origin);
void refresh();

const watchdog = byId("watchdog-enabled");
const watchdogState = byId("watchdog-status");
const watchdogForm = byId("watchdog-settings");
const watchdogInputs = [...watchdogForm.querySelectorAll("input")];
const watchdogUrl = "/api/workbench-host/chrome-watchdog";
let watchdogBusy = false, watchdogStopped = false, watchdogEnabled = false;
let watchdogDirty = false, watchdogInterval, watchdogTimer;
const watchdogLabels = {
  unavailable:"此实例未接入受管宿主。", disabled:"保活已关闭。",
  waiting:"保活已启用，尚未收到守护进程的状态。", starting:"正在拉起受管 Chrome。",
  running:"受管 Chrome 正在运行。", blocked:"受管 Chrome 未恢复。",
};
async function refreshWatchdog(patch,saveParams=false){
  if(watchdogBusy||watchdogStopped)return;
  watchdogBusy=true;
  clearTimeout(watchdogTimer);
  try{
    const options=patch?{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(patch)}:{cache:"no-store"};
    watchdog.disabled=true;
    watchdogForm.querySelector("button").disabled=true;
    const response=await fetch(watchdogUrl,options);
    if([401,403,429].includes(response.status))watchdogStopped=true;
    const data=await response.json();
    if(!response.ok)throw Error(data.error||"保活状态读取失败。");
    watchdogEnabled=data.enabled;
    watchdog.checked=watchdogEnabled;
    watchdog.disabled=!data.available;
    watchdogForm.hidden=!data.available;
    watchdogInterval=data.settings?.ui_refresh_seconds;
    if(saveParams){
      watchdogDirty=false;
      byId("watchdog-saved").textContent="保活参数已保存。";
    }
    if(data.available&&!watchdogDirty)for(const input of watchdogInputs)input.value=data.settings[input.name];
    watchdogState.textContent=(watchdogLabels[data.state]||"保活状态未知。")+
      (data.state==="running"&&data.browser_pid?` PID ${data.browser_pid}。`:"")+
      (data.state==="blocked"&&data.detail?` ${data.detail}`:"");
  }catch(error){
    watchdog.checked=watchdogEnabled;
    watchdog.disabled=true;
    watchdogState.textContent=error.message;
  }finally{
    watchdogBusy=false;
    watchdogForm.querySelector("button").disabled=watchdogStopped;
    if(watchdogInterval&&!watchdogStopped)watchdogTimer=setTimeout(()=>void refreshWatchdog(),1000*watchdogInterval);
  }
}
watchdog.onchange=()=>void refreshWatchdog({enabled:watchdog.checked});
watchdogForm.oninput=()=>{watchdogDirty=true;byId("watchdog-saved").textContent="";};
watchdogForm.onsubmit=event=>{
  event.preventDefault();
  void refreshWatchdog(Object.fromEntries(watchdogInputs.map(input=>[input.name,input.valueAsNumber])),true);
};
void refreshWatchdog();
