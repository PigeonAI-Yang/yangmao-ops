"""Verify local Firefox reservation rules in a fresh store, with no Firefox or platform launch."""
from pathlib import Path
from tempfile import mkdtemp
import json
import subprocess

from operations import ROOT, DAY, API, request, port
from role_versions import local_server, BIN


def main():
    folder=Path(mkdtemp(prefix="browser-work-",dir=ROOT/"state"))
    db=folder/"work.sqlite3"
    a=folder/"test-profile-a"
    b=folder/"test-profile-b"
    for p in (a,b):
        p.mkdir()
        (p/"prefs.js").write_text("// isolated configuration marker; no live profile\n",encoding="utf-8")

    def cli(*args,ok=True):
        proc=subprocess.run([str(BIN),"browser-work",*map(str,args),"--db",str(db)],cwd=ROOT,
                            capture_output=True,text=True,encoding="utf-8",timeout=12)
        assert (proc.returncode==0)==ok,(proc.returncode,proc.stderr)
        return json.loads(proc.stdout) if ok else proc.stderr

    cli("configure","--lane","x-follow","--profile",a,"--account","@ymtuanlive")
    cli("configure","--lane","x-unfollow","--profile",a,"--account","@ymtuanlive",ok=False)
    cli("configure","--lane","x-unfollow","--profile",b,"--account","@ymtuanlive")
    subprocess.run([str(BIN),"import","--date",DAY,"--db",str(db)],check=True,cwd=ROOT,
                   capture_output=True,timeout=12)
    n=port()
    get=request(n)

    def make(key,intent,user,status=200):
        work=f"{API}/role-work"
        payload={"action":"assign","request_key":key,"title":key,"kind":"interaction","brief":"本机隔离测试",
                 "actor":"统筹","assignee":"采集","recipient":"统筹","relationship":{
                     "intent":intent,"target":f"https://x.com/{user}","source":f"https://x.com/{user}",
                     "rationale":"本机测试输入，没有平台动作"}}
        state=get("POST",work,payload,status)
        if status!=200:return state
        assert get("POST",work,payload)==state
        ident=next(t["id"] for t in state["tasks"] if t["title"]==key)
        get("POST",work,{"action":"claim","id":ident,"actor":"采集"})
        return ident

    def action(id,verb,status=200,**rest):
        return get("POST",f"{API}/role-work/{id}/browser",{"action":verb,"actor":"采集",**rest},status)

    def reserve(id,lane,user,status=200):
        return action(id,"reserve",status,lane=lane,object=f"https://x.com/{user}")

    with local_server(db,n):
        first=make("关注候选甲","follow_candidate","SampleA")
        second=make("关注候选乙","follow_candidate","sampleb")
        make("取关复核甲","unfollow_review","samplea",409)
        other=make("另一个取关复核","unfollow_review","samplec")
        audit=make("夜审甲","nightly_audit","SampleA")
        obs={"action":"record_relationship","id":audit,"actor":"采集","observation":{
            "key":"unknown","outcome":"observation_unknown","evidence":"没有可确认的回关证明"}}
        responses=get("POST",f"{API}/role-work",obs)
        assert get("POST",f"{API}/role-work",obs)==responses
        targeted=next(x for x in responses["tasks"] if x["id"]==first)["relationship"]
        assert targeted["followback"]=="unknown" and len(targeted["observations"])==1
        get("POST",f"{API}/role-work",
            {**obs,"id":other,"observation":{**obs["observation"],"outcome":"unfollowed_manually"}},409)
        result=reserve(first,"x-follow","SampleA")
        assert result["reservation"]["state"]=="reserved" and result["reservation"]["pid"] is None
        assert next(r for r in result["lanes"] if r["lane"]=="x-nightly")["configured"] is False
        assert reserve(second,"x-follow","sampleb")["reservation"]["state"]=="waiting"
        reserve(other,"x-unfollow","samplea",409)
        action(first,"attach",409,pid=1,window="0",object="https://x.com/samplea",evidence="fake window")
        assert action(first,"takeover",evidence="本机夹具人工接管")["reservation"]["state"]=="human"
        assert action(first,"return_control",object="https://x.com/samplea",evidence="未能核窗口，留待对账")["reservation"]["state"]=="reconcile"
        stopped=action(first,"stop",reason="challenge",evidence="本机合成验证停点",not_before=None)
        block=stopped["reservation"]["account_stop"]["id"]
        reserve(other,"x-unfollow","samplec",409)
    with local_server(db,n):
        seen=get("GET",f"{API}/role-work/{first}/browser")["reservation"]
        assert seen["state"]=="reconcile" and seen["account_stop"]["id"]==block
        reserve(second,"x-follow","sampleb",409)
        assert cli("acknowledge-stop","--stop",block,"--receipt","本机夹具已核新界面")["browser_action"] is False
        assert reserve(second,"x-follow","sampleb")["reservation"]["state"]=="waiting"
        assert action(first,"release",result="no_action",evidence="本机夹具确认没有发起动作")["reservation"]["state"]=="released"
        assert reserve(second,"x-follow","sampleb")["reservation"]["state"]=="reserved"
        assert reserve(other,"x-unfollow","samplec")["reservation"]["state"]=="reserved"
    receipt=folder/"verification.json"
    receipt.write_text(json.dumps({"scope":"SQLite and API; isolated empty fixture profiles; no browser launched or website called",
        "tasks":[first,second,other,audit],"shared_stop_persisted":block,
        "same_profile_exclusion":True,"opposite_same_target_rejected":True,
        "shared_readonly_night_audit":True,"unknown_does_not_mean_no_followback":True,
        "wrong_local_window_rejected":True,"manual_release_after_reconciliation":True},ensure_ascii=False,indent=2),encoding="utf-8")
    print(receipt)


if __name__=="__main__":
    main()
