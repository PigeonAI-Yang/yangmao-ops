"""Foreground console for supervised role trials. Never takes or displays credentials."""
import argparse
from contextlib import closing
from datetime import date
from http.client import HTTPConnection
import json
from pathlib import Path
import re

from role_api_trial import ROOT,start_trial


class Rejected(RuntimeError):
    pass


class Case:
    def __init__(self, port,tokens,day,fact):
        self.port,self.tokens,self.fact=port,tokens,fact
        self.base=f"/api/days/{day}"
        self.key=f"supervised-short:{fact}"
        self.draft_url=f"{self.base}/drafts/{fact}/x"
        self.work_url=self.base+"/role-work"
        self.rev=None

    def request(self, method,path,role=None,body=None):
        headers={"Content-Type":"application/json"} if body is not None else {}
        if role is not None:
            headers["Authorization"]="Bearer "+self.tokens[role]
        try:
            with closing(HTTPConnection("127.0.0.1",self.port,timeout=10)) as c:
                c.request(method,path,json.dumps(body).encode("utf-8") if body is not None else None,headers)
                response=c.getresponse()
                result=json.loads(response.read())
        except (OSError,ValueError) as e:
            raise Rejected("回执未读到：请先执行 read 核对原稿、审核和原单，再判断下一步") from e
        if response.status!=200:
            raise Rejected(f"HTTP {response.status}：{result.get('error','请先回读原单')}")
        return result

    def day(self):
        return self.request("GET",self.base)

    def draft(self):
        return next((r for r in self.day()["drafts"] if r["fact"]==self.fact and r["channel"]=="x"),None)

    def tasks(self):
        return [t for t in self.request("GET",self.work_url)["tasks"] if t["fact"]==self.fact and t["kind"]=="short"]

    def task(self):
        results=self.tasks()
        if len(results)!=1:
            raise Rejected("未找到唯一短帖交付单；请先回读原任务")
        return self.request("GET",f"{self.work_url}/{results[0]['id']}")["task"]

    def selected_revision(self):
        saved=self.draft()
        if self.rev is None or not saved or self.rev != saved["revision"]:
            raise Rejected("没有当前试车稿版，或版本已变。先 read 核对；不要用旧版继续。")
        return self.rev

    def edition(self,revision):
        return next((v for v in self.request("GET",self.draft_url+"/workflow")["versions"] if v["revision"]==revision),None)

    def read(self):
        draft=self.draft()
        tasks=self.tasks()
        if draft:
            print(json.dumps({k:draft.get(k) for k in ("fact","channel","title","body","revision","layout")},ensure_ascii=False))
            print("审核原回执",json.dumps(self.edition(draft["revision"]),ensure_ascii=False))
        else:
            print("本卡尚未保存 X 短帖")
        for item in tasks:
            direct=self.request("GET",f"{self.work_url}/{item['id']}")
            print("岗位原单",json.dumps(direct["task"],ensure_ascii=False))
        if not tasks:
            print("本卡尚无短帖交付单")

    def write(self,role,body):
        self.request("POST",self.work_url,role,body)

    def command(self,name,args):
        if name=="read":
            self.read()
            return
        if name=="save":
            if len(args)!=1:
                raise Rejected("用法：save <已审阅的 UTF-8 JSON 文件绝对路径>")
            content=json.loads(Path(args[0]).read_text(encoding="utf-8-sig"))
            if set(content)-{"title","body","layout","attachment_ids","expected_revision"} or "expected_revision" not in content:
                raise Rejected("稿件 JSON 只接 title、body、expected_revision、可选 layout 或 attachment_ids")
            current=self.draft()
            if content["expected_revision"]!=(current["revision"] if current else 0):
                raise Rejected("JSON 的 expected_revision 与回读不同；先 read，不要覆盖")
            result=self.request("PUT",self.draft_url,"WRITER",content)
            saved=self.draft()
            if saved["revision"]!=result["revision"] or any(saved[k]!=content[k] for k in ("title","body")):
                raise Rejected("回读不一致，暂停")
            self.rev=saved["revision"]
        elif name in ("fact-check","approve","return"):
            rev=self.selected_revision()
            if len(args)!=1 or not args[0].strip():
                raise Rejected("此命令需要一条意见")
            me,action={"fact-check":("FACT_CHECK","record_fact_check"),
                       "approve":("BRAND","approve"),"return":("BRAND","request_changes")}[name]
            self.request("POST",self.draft_url+"/workflow",me,{"action":action,"revision":rev,"note":args[0]})
            result=self.edition(rev)
            exact=result["fact_check"] if action=="record_fact_check" else result["review"]
            if exact["note"]!=args[0].strip():
                raise Rejected("意见回读不一致，暂停")
        elif name=="assign":
            self.selected_revision()
            self.write("CEO",{"action":"assign","request_key":self.key,"kind":"short",
                              "title":f"{self.fact}｜试车短帖交付","brief":"副本交付试车",
                              "actor":"CEO","assignee":"写手","recipient":"CEO","fact":self.fact})
        elif name=="claim":
            self.write("WRITER",{"action":"claim","id":self.task()["id"],"actor":"写手"})
        elif name=="deliver":
            rev=self.selected_revision()
            self.write("WRITER",{"action":"deliver","id":self.task()["id"],"actor":"写手",
                                 "result":f"试车交付 {self.fact} / x / r{rev}",
                                 "binding":{"fact":self.fact,"channel":"x","revision":rev}})
        elif name=="receive":
            rev=self.selected_revision()
            task=self.task()
            if len(args)!=1 or not args[0].isdecimal():
                raise Rejected("用法：receive <read 查到的原交付包号>")
            wanted=int(args[0])
            package=next((p for p in task["packages"] if p["sequence"]==wanted and p["fact"]==self.fact
                          and p["channel"]=="x" and p["revision"]==rev and p["current"]),None)
            if not package:
                raise Rejected("原单没有匹配当前稿版的这只包，停止签收")
            self.write("CEO",{"action":"receive","id":task["id"],"actor":"CEO","package":wanted})
            signed=self.task()
            package=next(p for p in signed["packages"] if p["sequence"]==wanted)
            if signed["state"]!="received" or package["received_by"]!="CEO" or not package["received_at"]:
                raise Rejected("未能独立回读原签收，停止")
            proof={"purpose":"isolated-role-trial","day":self.base.rsplit("/",1)[1],"fact":self.fact,
                   "channel":"x","revision":rev,"task":signed["id"],"package":wanted,
                   "signed_at":package["received_at"],"signer":package["received_by"],
                   "review":self.edition(rev)}
            dest=ROOT/"target"/f"role-case-{self.port}-{self.fact}-r{rev}.json"
            dest.write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
            print(f"回读签收成功：#{signed['id']} / 包 {wanted} / r{rev}；证据 {dest}")
        else:
            raise Rejected("未知命令；此入口没有排期或发布功能")
        self.read()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture",type=Path,required=True)
    parser.add_argument("--day",type=date.fromisoformat,required=True)
    parser.add_argument("--fact")
    args=parser.parse_args()
    if args.fact and not re.fullmatch(r"P-\d{8}-\d+",args.fact):
        parser.error("--fact 只接受真实 P 事实卡号")
    with start_trial(ROOT/"target/debug/yangmao-ops.exe",args.fixture) as (port,tokens,db):
        print(f"ISOLATED / 禁止排期发布 / http://127.0.0.1:{port} / 副本 {db}",flush=True)
        case=Case(port,tokens,str(args.day),args.fact)
        snapshot=case.day()
        facts={r["id"]:r["title"] for r in snapshot["facts"]}
        if not args.fact:
            for key,title in facts.items():
                print(f"{key}  {title}")
            return
        if args.fact not in facts:
            parser.exit(2,"该副本和业务日没有 CEO 指定的卡；请使用包含该卡的独立业务副本。\n")
        if case.tasks():
            parser.exit(2,"该卡在副本已有短帖原单。请选另一张没有同类原单的卡，避免误操作历史单。\n")
        print(f"选定 {args.day} / {args.fact} / X 短帖：{facts[args.fact]}")
        print("命令：read | save JSON路径 | fact-check 意见 | approve 意见 | return 意见 | assign | claim | deliver | receive 包号 | quit")
        try:
            while True:
                raw=input("副本> ").strip()
                name,_,arg=raw.partition(" ")
                if name=="quit":
                    return
                if not name:
                    continue
                try:
                    case.command(name,[arg.strip().strip('"')] if arg else [])
                except (Rejected,OSError,ValueError) as e:
                    print(f"未继续：{e}",flush=True)
        except (EOFError,KeyboardInterrupt):
            pass
        finally:
            print("结束：关闭隔离服务并释放临时副本；签收证据原位保留。",flush=True)


if __name__=="__main__":
    main()
