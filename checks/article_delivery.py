"""Replay the received Qoder pack and its publication controls on a real local Firefox.

Only a SQLite backup and a loopback editor/public-page fixture are written.
"""
from base64 import b64decode
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
from html import escape
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import mkdtemp
from threading import Thread
import json
import re
import sqlite3
import subprocess
import sys
import time

from playwright.sync_api import expect, sync_playwright
from firefox_draft import ASSETS, BIN, FIREFOX, HOME, listener, wait_for
from operations import ROOT, DAY, API, isolated_browser, port, request

TASK = 8
FACT = "P-20261128-01"
EXPECTED_COVER = "fd61f78358ee51d54dfdd0ea3ee3c80c1a8c1a63e7c52be8cba8055cd5f4eedf"
EDIT = HOME+"/edit/382"
PREVIEW = EDIT+"/preview"
PUBLIC = "/ymtuanlive/status/9990000000000000382"
SHORT = "/compose/post"
BILI = "/platform/upload-manager/article"
BILI_ANALYSIS = "/platform/data-up/video/analysis?bvid=BV1841tztEE3"
ROLE = "统筹"


@contextmanager
def platform():
    fixture = {"route":HOME,"title":"","html":"","cover":"","author":"wrong","article_control":"写文章",
               "created":0,"uploads":0,"document_requests":[],"draft_rows":[],"empty_verified":False,
               "hide_create_receipt":False,"native":False,"keys":0,"cover_trusted":False,"broken":False,"submits":0,
               "ocria":False,"paste_count":0,"inline_uploads":[]}

    class Handler(BaseHTTPRequestHandler):
        def send(self, body, mime="text/html; charset=utf-8", status=200):
            data=body.encode() if isinstance(body,str) else body
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length",str(len(data)))
            self.send_header("Cache-Control","no-store")
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            data=self.rfile.read(int(self.headers.get("Content-Length","0")))
            if self.path=="/create":
                fixture["created"]+=1
                if not fixture["hide_create_receipt"]:
                    fixture["route"]=EDIT
            elif self.path=="/text":
                fixture.update(json.loads(data))
            elif self.path=="/key":
                fixture["keys"]+=1
            elif self.path=="/submit":
                if fixture.get("clock_publish"):
                    short_key=fixture.get("short_key")
                    if fixture.get("coexist_editors") and data==b"382":
                        short_key=None
                    elif fixture.get("coexist_editors"):
                        fixture["unexpected_submits"]=fixture.get("unexpected_submits",0)+1
                        return self.send("The short post is disabled in this check",status=409)
                    submitted=json.loads(data) if short_key else None
                    if fixture["submits"] or (submitted["key"]!=short_key if short_key else data!=b"382"):
                        fixture["unexpected_submits"]=fixture.get("unexpected_submits",0)+1
                        return self.send("Duplicate or wrong draft",status=409)
                    fixture["received_intent"]=fixture["intent_reader"]()
                    fixture["published"]=datetime.now(timezone.utc).isoformat()
                    fixture["public_title"]=fixture["title"]
                    fixture["public_html"]=fixture["html"]
                    fixture["public_cover"]=fixture["cover"]
                    if short_key:
                        fixture["public_short_body"]=submitted["body"]
                    fixture["author"]="ymtuanlive"
                fixture["submits"]+=1
            elif self.path=="/cover":
                fixture["uploads"]+=1
                fixture["cover"]=data.decode()
                fixture["cover_trusted"]=self.headers.get("X-Cloud-Cover-Trusted")=="true"
                if fixture.get("clock_publish"):
                    digest=sha256(b64decode(data.split(b",",1)[1],validate=True)).hexdigest()
                    fixture["cover_id"]=digest
                    return self.send(json.dumps({"id":digest}),"application/json")
            elif fixture["ocria"] and self.path=="/paste":
                fixture["paste_count"]+=1
            elif fixture["ocria"] and self.path=="/inline":
                content=b64decode(data.split(b",",1)[1],validate=True)
                digest=sha256(content).hexdigest()
                fixture["inline_uploads"].append({"sha256":digest,"bytes":len(content),
                    "trusted":self.headers.get("X-Inline-Trusted")=="true"})
                return self.send(json.dumps({"id":None if fixture.get("hide_inline_readback") else digest}),"application/json")
            else:
                return self.send("Not Found",status=404)
            self.send("")

        def do_GET(self):
            if self.path=="/route":
                return self.send(json.dumps(fixture["route"]),"application/json")
            if self.path=="/article-control":
                return self.send(json.dumps({"label":fixture["article_control"],"empty":fixture["empty_verified"]}),"application/json")
            if self.path=="/favicon.ico":
                return self.send("",status=404)
            fixture["document_requests"].append(self.path)
            if self.path==HOME:
                fields=f'<h1>文章</h1><button id="article-control" onclick="fetch(\'/create\',{{method:\'POST\'}})">{escape(fixture["article_control"])}</button>'
                fields+="".join(f'<div role="listitem"><span dir="auto">{escape(title)}</span><a href="{HOME}/edit/{i}" aria-label="Edit draft">✎</a></div>' for i,title in fixture["draft_rows"])
            elif self.path==EDIT:
                cover_id=f' data-fixture-cover-id="{fixture["cover_id"]}"' if fixture.get("cover_id") else ""
                fields=f"""<textarea data-draft-title>{escape(fixture["title"])}</textarea>
                <div data-draft-body contenteditable="true" style="min-height:30px">{fixture["html"]}</div>
                <div data-draft-cover style="min-height:30px"><input type="file" accept="image/*">
                {('<img'+cover_id+' src="'+fixture["cover"]+'">') if fixture["cover"] else ""}
                </div>"""
                if fixture["native"]:
                    fields+='<button id="style">Normal</button><button id="ol">Numbered list</button><button id="ul">Bulleted list</button>'
                if fixture["ocria"]:
                    fields+='<button aria-label="Add media content">+</button>'
                if fixture.get("clock_publish"):
                    fields+='<button data-fixture-article-submit>Publish</button>'
                if fixture["broken"]:
                    fields='<h1>Something went wrong. Try again.</h1>'
            elif self.path==PREVIEW:
                cover_id=f' data-fixture-cover-id="{fixture["cover_id"]}"' if fixture.get("cover_id") else ""
                fields=f"""<h1>{escape(fixture["title"])}</h1>
                    <img data-fixture-preview-cover{cover_id} src="{fixture["cover"]}">
                    <div data-testid="twitterArticleRichTextView">{fixture["html"]}</div>"""
            elif self.path=="/ymtuanlive" and fixture.get("clock_publish"):
                if fixture.get("block_feed"):
                    fixture["feed_release"].wait(timeout=12)
                public_key="382" if fixture.get("coexist_editors") else fixture.get("short_key","382")
                fields=f'<a data-fixture-draft="{public_key}" href="{PUBLIC}">Read published article</a>' if fixture["submits"] else ""
            elif self.path==SHORT:
                short_attr=f' data-fixture-short-submit="{fixture["short_key"]}"' if fixture.get("short_key") else ""
                fields=f"""<div role="dialog"><div data-short-body contenteditable="true"
                    style="min-height:30px;white-space:pre-wrap">{escape(fixture.get("short_body",""))}</div>
                    <input data-testid="fileInput" type="file" accept="image/*"><button{short_attr}>Post</button></div>"""
            elif self.path==BILI:
                fields="""<header><a href="https://space.bilibili.com/3747586991197374">当前创作者</a></header>
                    <article class="article-item" data-bvid="BV1841tztEE3">
                    <a href="https://www.bilibili.com/video/BV1841tztEE3">TypingMind</a><span>播放量</span><span>1248</span>
                    <span>点赞数</span><span>8</span><span>评论数：2</span><span>评论数：9</span>
                    <a href="{analysis_url}">数据分析</a></article>""".format(analysis_url=fixture.get("analysis_url",BILI_ANALYSIS))
            elif self.path==BILI_ANALYSIS:
                if fixture.get("analysis_limit"):
                    return self.send("Too many requests",status=429)
                work=fixture.get("analysis_work","BV1841tztEE3")
                fields=f"""<header><a href="https://space.bilibili.com/3747586991197374">当前创作者</a></header>
                    <article data-bvid="{work}"><a href="https://www.bilibili.com/video/{work}">TypingMind</a>
                    <p>播放量：1300 次</p><p>完播率：32.5%</p><p>平均播放时长</p><p>25.5 秒</p><p>投币量：—</p></article>"""
            elif self.path==PUBLIC:
                published=fixture.get("published","")
                if fixture.get("clock_publish") and not fixture["submits"]:
                    return self.send("Unknown article",status=404)
                cover=""
                if fixture.get("public_cover"):
                    cover=f'<img data-fixture-public-cover data-fixture-cover-id="{fixture["cover_id"]}" src="{fixture["public_cover"]}">'
                author=f"""<a href="/{fixture["author"]}">@{fixture["author"]}</a>
                    <a href="{PUBLIC}"><time datetime="{published}">{published}</time></a>"""
                if fixture.get("short_key") and not fixture.get("coexist_editors"):
                    cover=f'<img data-fixture-public-short data-fixture-short-id="{fixture["cover_id"]}" src="{fixture["public_cover"]}">' if fixture.get("public_cover") else ""
                    fields=author+f'<div data-fixture-short-post style="white-space:pre-wrap">{escape(fixture["public_short_body"])}</div>'+cover
                else:
                    fields=f"""{author}
                    <h1>{escape(fixture.get("public_title",fixture["title"]))}</h1>
                    {cover}<div data-testid="twitterArticleRichTextView">{fixture.get("public_html",fixture["html"])}</div>"""
            else:
                return self.send("Access Denied",status=403)
            self.send(f"""<!doctype html><meta charset="utf-8"><button data-testid="SideNav_AccountSwitcher_Button">@ymtuanlive</button><main {'data-ym-native-input' if fixture["native"] else ''}>{fields}</main>
             <script>
              const title=document.querySelector('[data-draft-title]');
              const body=document.querySelector('[data-draft-body]');
              const cover=document.querySelector('[data-draft-cover]');
              const short=document.querySelector('[data-short-body]');
              if(short){{
                short.addEventListener('keydown',event=>{{if(event.isTrusted)fetch('/key',{{method:'POST'}});}});
                document.querySelector('[data-testid="fileInput"]').addEventListener('change',event=>{{
                  const reader=new FileReader();
                  reader.onload=async()=>{{
                    const attachments=document.createElement('div');attachments.dataset.testid='attachments';
                    const image=document.createElement('img');image.src=reader.result;attachments.append(image);
                    const upload=fetch('/cover',{{method:'POST',body:reader.result,
                      headers:{{'X-Cloud-Cover-Trusted':String(event.isTrusted)}}}});
                    if(document.querySelector('[data-fixture-short-submit]'))
                      image.dataset.fixtureShortId=(await (await upload).json()).id;
                    short.parentElement.append(attachments);
                  }};
                  reader.readAsDataURL(event.target.files[0]);
                }});
                const post=document.querySelector('[role="dialog"] button');
                post.onclick=()=>{{fetch('/submit',{{method:'POST',keepalive:true,
                  body:post.dataset.fixtureShortSubmit?JSON.stringify({{key:post.dataset.fixtureShortSubmit,body:short.innerText}}):null}});}};
              }}
              const save=()=>fetch('/text',{{method:'POST',body:JSON.stringify({{title:title.value,html:body.innerHTML}})}});
              const native={str(fixture["native"]).lower()};
              const ocria={str(fixture["ocria"]).lower()};
              const clockPublish={str(bool(fixture.get("clock_publish"))).lower()};
              const publish=document.querySelector('[data-fixture-article-submit]');
              if(publish)publish.onclick=()=>fetch('/submit',{{method:'POST',body:'382',keepalive:true}});
              body?.addEventListener('paste',event=>{{
                event.preventDefault();
                if(ocria){{
                  document.execCommand('insertHTML',false,event.clipboardData.getData('text/html'));
                  save();fetch('/paste',{{method:'POST'}});
                }} else if(!native)body.innerHTML=event.clipboardData.getData('text/html');
              }});
              if(ocria && body) {{
                document.querySelector('[aria-label="Add media content"]').onclick=()=>{{
                  const focus=document.getSelection().focusNode;
                  const slot=(focus.nodeType===1?focus:focus.parentElement).closest('p,div:not([contenteditable])');
                  if(!slot||!body.contains(slot)||slot.innerText.trim())return;
                  const menu=document.createElement('div');menu.role='menu';
                  const media=document.createElement('button');media.textContent='Media';menu.append(media);
                  document.querySelector('main').append(menu);
                  media.onclick=()=>{{
                    menu.remove();
                    const dialog=document.createElement('div');dialog.role='dialog';
                    dialog.innerHTML='<button aria-label="Add photos or video">Choose</button><input type="file" accept="image/*">';
                    dialog.querySelector('input').onchange=event=>{{
                      const reader=new FileReader();
                      reader.onload=async()=>{{
                        const report=await (await fetch('/inline',{{method:'POST',body:reader.result,
                          headers:{{'X-Inline-Trusted':String(event.isTrusted)}}}})).json();
                        if(!report.id)return;
                        const figure=document.createElement('figure');
                        const image=document.createElement('img');image.src=reader.result;image.dataset.fixtureInlineId=report.id;
                        figure.append(image);slot.replaceWith(figure);dialog.remove();await save();
                      }};
                      reader.readAsDataURL(event.target.files[0]);
                    }};
                    document.querySelector('main').append(dialog);
                  }};
                }};
              }}
              if(native && body) {{
                body.addEventListener('keydown',event=>{{
                  if(event.isTrusted) fetch('/key',{{method:'POST'}});
                }});
                body.addEventListener('input',save);
                const current=()=>{{
                  const focus=document.getSelection().focusNode;
                  const child=focus.nodeType===1?focus:focus.parentElement;
                  return child.closest('h2,h3,p,li,div:not([contenteditable])');
                }};
                const transform=(row,tag)=>{{
                  if(!row||!body.contains(row))return;
                  if(tag==='ul'||tag==='ol'){{
                    const previous=row.previousElementSibling;
                    const list=previous?.localName===tag?previous:document.createElement(tag);
                    if(!list.parentNode)row.before(list);
                    const item=document.createElement('li');item.innerHTML=row.innerHTML;
                    list.append(item);row.remove();
                  }} else {{
                    const formatted=document.createElement(tag);formatted.innerHTML=row.innerHTML;
                    row.replaceWith(formatted);
                  }}
                  save();
                }};
                for(const kind of ['ul','ol'])document.querySelector('#'+kind).onclick=()=>transform(current(),kind);
                document.querySelector('#style').onclick=()=>{{
                  const row=current();
                  const menu=document.createElement('div');menu.role='menu';
                  for(const [tag,label] of [['p','Normal'],['h2','Heading 1'],['h3','Heading 2']]){{
                    const option=document.createElement('button');option.innerText=label;
                    option.onclick=()=>{{menu.remove();transform(row,tag);}};menu.append(option);
                  }}
                  document.querySelector('main').append(menu);
                }};
              }}
              title?.addEventListener('input',save);
              cover?.querySelector('input').addEventListener('change',event=>{{
                const reader=new FileReader();
                reader.onload=()=>{{
                  const dialog=document.createElement('div');
                  dialog.role='dialog';
                  dialog.innerHTML='<img><button data-testid="applyButton">应用</button>';
                  dialog.querySelector('img').src=reader.result;
                  dialog.querySelector('button').onclick=async()=>{{
                    dialog.remove(); const image=document.createElement('img');image.src=reader.result;
                    const response=fetch('/cover',{{method:'POST',body:reader.result,headers:{{'X-Cloud-Cover-Trusted':String(event.isTrusted)}}}});
                    if(clockPublish) image.dataset.fixtureCoverId=(await (await response).json()).id;
                    cover.append(image);
                  }};
                  document.querySelector('main').append(dialog);
                }};
                reader.readAsDataURL(event.target.files[0]);
              }});
              setInterval(async()=>{{
                const route=await (await fetch('/route')).json();
                if (route!==location.pathname && !{json.dumps([PREVIEW,BILI,BILI_ANALYSIS.split("?")[0]]+([PUBLIC,"/ymtuanlive"] if fixture.get("clock_publish") else [])+([SHORT,EDIT] if fixture.get("coexist_editors") else []))}.includes(location.pathname)) location.href=route;
                const articleControl=document.querySelector("#article-control");
                if (articleControl) {{
                  const control=await (await fetch("/article-control")).json();
                  articleControl.textContent=control.label;
                  if(control.empty&&!document.querySelector("#known-empty")){{
                    const marker=document.createElement("p");marker.id="known-empty";marker.textContent="No drafts yet";
                    document.querySelector("main").append(marker);
                  }}
                }}
              }},250);
             </script>""")

        def log_message(self,*args):
            pass

    with ThreadingHTTPServer(("127.0.0.1",0),Handler) as server:
        worker=Thread(target=server.serve_forever,daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}",fixture
        finally:
            server.shutdown()
            worker.join()


def render_pack(body):
    blocks=[]
    for part in body.strip().split("\n\n"):
        lines=part.strip().splitlines()
        if lines[0].startswith("## ") and len(lines)==1:
            blocks.append(f"<h2>{escape(lines[0][3:])}</h2>")
        elif lines[0].startswith("### ") and len(lines)==1:
            blocks.append(f"<h3>{escape(lines[0][4:])}</h3>")
        elif all(re.match(r"\d+\. ",line) for line in lines):
            blocks.append("<ol>"+"".join(f"<li>{escape(line.split('. ',1)[1])}</li>" for line in lines)+"</ol>")
        elif all(line.startswith("- ") for line in lines):
            blocks.append("<ul>"+"".join(f"<li>{escape(line[2:])}</li>" for line in lines)+"</ul>")
        else:
            blocks.append(f"<p>{escape(part.strip())}</p>")
    return "".join(blocks)


def main(mode=None):
    from base64 import b64decode
    folder=Path(mkdtemp(prefix="firefox-article-delivery-",dir=ROOT/"state"))
    db=folder/"verification.sqlite3"
    profile=folder/"fixture-profile"
    profile.mkdir()
    (profile/"prefs.js").write_text("",encoding="utf-8")
    prefs={"network.proxy.type":1,"network.proxy.http":"127.0.0.1","network.proxy.http_port":1,
        "network.proxy.ssl":"127.0.0.1","network.proxy.ssl_port":1,"network.proxy.no_proxies_on":"localhost,127.0.0.1",
        "browser.aboutwelcome.enabled":False,"browser.startup.homepage_override.mstone":"ignore",
        "browser.shell.checkDefaultBrowser":False,"browser.startup.page":0}
    (profile/"user.js").write_text("".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});\n" for k,v in prefs.items()),encoding="utf-8")
    with platform() as (origin,fixture):
        with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as src,sqlite3.connect(db) as copy:
            src.backup(copy)
            if mode in ("account_stop","account_stop_ui"):
                stop=copy.execute("""SELECT number,reason,not_before,cleared_at FROM firefox_account_stops
                    WHERE account='@ymtuanlive' AND cleared_at IS NULL ORDER BY number DESC LIMIT 1""").fetchone()
                assert stop and stop[1]=="rate_limit",stop
                object_url=copy.execute("SELECT object FROM firefox_slots WHERE task=8").fetchone()[0]
        if mode in ("account_stop","account_stop_ui"):
            results=[]
            for _ in range(2):
                num=port()
                query=request(num)
                route=f"{API}/role-work/8/browser"
                with subprocess.Popen([BIN,"serve","--daily","--port",str(num),"--db",db,"--assets",ASSETS,
                        "--firefox-observer",FIREFOX,"--firefox-fixture-origin",origin],cwd=ROOT,stdout=subprocess.DEVNULL,
                        stderr=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW) as service:
                    try:
                        wait_for(lambda: listener(num))
                        reservation=query("GET",route)["reservation"]
                        assert reservation["object"]==object_url and reservation["account_stop"]["id"]==stop[0]
                        assert reservation["account_stop"]["not_before"]==stop[2]
                        held=query("POST",route+"/draft",{"action":"resume_layout","actor":ROLE})
                        assert held["reason"]=="account_stop" and not held["connected"],held
                        tasks={t["id"]:t for t in query("GET","/api/task-admin")["tasks"]}
                        for name in ("morning","relationship_follow","x_article_delivery","x_short_schedule"):
                            pause=tasks[name]["online_hold"]
                            assert pause["id"]==stop[0] and pause["source_task"]==8 and pause["recovery"]=="unconfirmed",pause
                        review_hold=tasks["relationship_review"]["online_hold"]
                        assert review_hold["id"]==stop[0] and "本地到期派单照常" in review_hold["affected"],review_hold
                        for name in ("video_evening","video_late"):
                            platforms={p["id"]:p for p in tasks[name]["platforms"]}
                            assert platforms["x"]["online_hold"]["id"]==stop[0] and "online_hold" not in platforms["bilibili"]
                        if mode=="account_stop_ui" and not results:
                            from operations import CN
                            with sync_playwright() as pw:
                                browser,page,url=isolated_browser(pw,num)
                                try:
                                    today=datetime.now(CN).date().isoformat()
                                    page.goto(url+f"?date={today}&view=work")
                                    page.get_by_role("textbox",name="我使用的角色名").fill(ROLE)
                                    expect(page.get_by_role("heading",name=re.compile(r"^#8 ·"))).to_have_count(0)
                                    page.goto(url+f"?date={DAY}&view=work")
                                    page.get_by_role("textbox",name="我使用的角色名").fill(ROLE)
                                    expect(page.get_by_role("heading",name=re.compile(r"^#8 ·"))).to_be_visible()
                                    page.goto(url+f"?date={today}&view=task-admin")
                                    expect(page.get_by_text(re.compile(r"(?:HTTP\s*)?429")).first).to_be_visible()
                                    expect(page.get_by_text(re.compile(r"(?:恢复.{0,5}未知|未确认恢复|恢复时间未确认)")).first).to_be_visible()
                                    page.screenshot(path=folder/"task-admin-hold.png",full_page=True)
                                finally:
                                    browser.close()
                        connection=HTTPConnection("127.0.0.1",num,timeout=15)
                        try:
                            connection.request("POST",f"{API}/role-work/12/browser",
                                json.dumps({"action":"reserve","actor":ROLE,"lane":"x-short","object":origin+SHORT}).encode(),
                                {"Origin":f"http://127.0.0.1:{num}","Content-Type":"application/json"})
                            rejected=connection.getresponse()
                            error=json.loads(rejected.read())
                            assert rejected.status==409 and "访问停点" in error["error"],error
                        finally:
                            connection.close()
                        results.append({"pid":service.pid,"original_article":reservation["object"],
                            "stop":reservation["account_stop"],"article_result":held["reason"],"short_result":error["error"],
                            "task_admin_online_hold":tasks["relationship_follow"]["online_hold"]})
                    finally:
                        service.terminate()
                        service.wait(timeout=8)
            assert not fixture["document_requests"]
            evidence={"scope":"read-only backup of the actual account hold; two isolated starts",
                "binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"runs":results,
                "fixture_document_requests":len(fixture["document_requests"])}
            (folder/"verification.json").write_text(json.dumps(evidence,ensure_ascii=False,indent=2),encoding="utf-8")
            print(folder/"verification.json")
            return
        with sqlite3.connect(db) as copy:
            # Loopback success cases isolate account state as well as browser profiles.
            copy.execute("DELETE FROM firefox_account_stops")
            if mode=="short":
                copy.execute("UPDATE firefox_profiles SET profile=? WHERE lane='x-short'",(str(profile),))
                copy.execute("DELETE FROM firefox_slots WHERE task=12")
            # These cases replay the first local operation using the original approved package.
            # The formal task may now be pending; its real browser state is never replayed.
            copy.execute("DELETE FROM firefox_draft_creations WHERE task=?",(TASK,))
            if copy.execute("SELECT count(*) FROM sqlite_master WHERE name='firefox_article_cover_attempt'").fetchone()[0]:
                copy.execute("DELETE FROM firefox_article_cover_attempt WHERE task=?",(TASK,))
            copy.execute("DELETE FROM firefox_article_work WHERE task=?",(TASK,))
            copy.execute("DELETE FROM firefox_slot_events WHERE task=? AND action IN ('bind-draft','create-draft','verified-existing-draft')",(TASK,))
            if mode!="short":
                copy.execute("UPDATE firefox_profiles SET profile=? WHERE lane='x-article'",(str(profile),))
            if mode=="shared_bili":
                shared_profile=folder/"shared-profile"
                shared_profile.mkdir()
                for name in ("prefs.js","user.js"):
                    (shared_profile/name).write_bytes((profile/name).read_bytes())
                copy.execute("UPDATE firefox_profiles SET profile=? WHERE lane='bilibili-metrics'",(str(shared_profile),))
                copy.execute("DELETE FROM firefox_slots WHERE lane='bilibili-metrics'")
            result=copy.execute("UPDATE firefox_slots SET object=?,state='reserved',pid=NULL,birth=NULL,hwnd=NULL WHERE task=?",
                                (origin+(EDIT if mode and (mode.startswith("native") or mode=="shared_bili") else HOME),TASK))
            assert result.rowcount==1
            if mode and (mode.startswith("native") or mode=="shared_bili"):
                copy.execute("""INSERT INTO firefox_article_work(task,day,fact,rev,digest,object,attempted_at)
                    VALUES(8,?,?,2,?,?,?)""",(DAY,FACT,"0c260294ab86c7bc0a497400c3f9123197dfc7ed01d38ccc3f033d673657a267",
                    origin+EDIT,"2026-11-28T17:30:00Z"))
        num=port()
        route=f"{API}/role-work/{TASK}/browser"
        base=f"http://127.0.0.1:{num}"
        get=request(num)
        def action(name, status=200, **fields):
            body=json.dumps({"action":name,"actor":ROLE,**fields},ensure_ascii=False).encode()
            with_http=HTTPConnection("127.0.0.1",num,timeout=36)
            try:
                with_http.request("POST",route+"/draft",body,{"Content-Type":"application/json","Origin":base})
                reply=with_http.getresponse()
                result=json.loads(reply.read())
                assert reply.status==status,(name,reply.status,result)
                return result
            finally:
                with_http.close()
        with subprocess.Popen([BIN,"serve","--daily","--port",str(num),"--db",db,"--assets",ASSETS,
                "--firefox-observer",FIREFOX,"--firefox-fixture-origin",origin],cwd=ROOT,stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,creationflags=subprocess.CREATE_NO_WINDOW) as service:
            try:
                wait_for(lambda: listener(num))
                if mode=="shared_bili":
                    # No prior browser is adopted; configure policy while the fixture role is inactive.
                    with sqlite3.connect(db) as copy:
                        copy.execute("UPDATE firefox_slots SET state='waiting' WHERE task=?",(TASK,))
                    for lane in ("x-article","bilibili-metrics"):
                        get("POST","/api/browser-routing",{"lane":lane,"engine":"auto","strategy":"shared",
                            "profile_lane":"bilibili-metrics","group":"yangmao-work"})
                    with sqlite3.connect(db) as copy:
                        copy.execute("UPDATE firefox_slots SET state='reserved' WHERE task=?",(TASK,))
                    approved=get("GET",f"{API}/drafts/{FACT}/x_article/prefill/2")
                    first,second=re.findall(r"<p>(.*?)</p>",render_pack(approved["body"]),flags=re.S)[:2]
                    fixture.update(route=EDIT,native=True,title=approved["title"],html=f"<p>{first}</p><p>{second[:25]}</p>")
                    assert action("start")["connected"]
                    opened=action("open")
                    assert opened["navigation"]=="arrived" and opened["page"]["draft_id"]=="382",opened
                    original=get("GET",route)["reservation"]
                    assert original["state"]=="attached"
                    edit=action("resume_layout")
                    assert edit.get("layout") in ("resume_available","body_matches_cover_pending"),edit
                    before_b=action("observe")
                    key_count=fixture["keys"]
                    assert key_count>0
                    query="/api/days/2026-11-29/video-metrics/bilibili"
                    capture_request={"episode":"2026-11-27","url":"https://www.bilibili.com/video/BV1841tztEE3",
                        "delivery_receipt":"G:/Yangmao-Media/video/2026-11-27-daily/delivery/daily-r2/发布记录.json",
                        "run_key":"group-b-while-a"}
                    matched=get("POST",query,capture_request)
                    sample=matched["receipt"]["platforms"][0]["samples"][0]
                    grouped=matched["receipt"]["platforms"][0]
                    b_tab=matched["receipt"]["result"]["managed_tab"]
                    assert sample["value"]==1248 and sample["precision"]=="creator_fixture_exact"
                    result=get("GET","/api/days/2026-11-29")
                    actual_job=next(row for row in result["video_metrics"]["jobs"] if row["slot"]=="manual-bili-group-b-while-a")
                    assert actual_job["result"]==matched["receipt"]
                    sources={s["surface"]:s for s in grouped["surfaces"]}
                    assert sources["work_list"]["status"]==sources["analysis"]["status"]=="observed",sources
                    assert sources["work_list"]["ambiguous_labels"]==["评论数"],sources
                    assert sources["analysis"]["unconfirmed_labels"]==["投币量"],sources
                    analysis={(s["label"],s["value"],s["unit"]) for s in grouped["samples"] if s["surface"]=="analysis"}
                    assert analysis=={("播放量","1300","次"),("完播率","32.5","%"),("平均播放时长","25.5","秒")},grouped
                    raw_originals={s:get("GET",d["original_url"]) for s,d in sources.items()}
                    assert all(sha256(raw).hexdigest()==sources[s]["original_url"].rsplit("/",1)[1]
                               for s,raw in raw_originals.items())
                    originals={s:json.loads(raw) for s,raw in raw_originals.items()}
                    assert all(s==record["surface"] and record["observation"]["bvid"]=="BV1841tztEE3"
                               for s,record in originals.items())
                    assert all("analysis" not in record["observation"] for record in originals.values())
                    assert b_tab["window"]==opened["managed_tab"]["window"] and b_tab["context"]!=opened["managed_tab"]["context"]
                    assert get("GET",route)["reservation"]["state"]=="attached"
                    action("layout",409)
                    action("resume_layout",403,actor="测试的第二个发布人")
                    reread=action("observe")
                    assert reread["managed_tab"]["context"]==opened["managed_tab"]["context"] and reread["page"]["draft_id"]=="382"
                    assert reread["page"]["title"]==approved["title"] and fixture["keys"]==key_count
                    assert reread["page"]["paragraphs"]==before_b["page"]["paragraphs"] and fixture["submits"]==0
                    assert get("POST",query,capture_request)["deduplicated"]
                    assert fixture["document_requests"].count(BILI_ANALYSIS)==1
                    release="/api/video-metrics/bilibili/release"
                    payload={"window":b_tab["window"],"context":b_tab["context"]}
                    get("POST",release,{**payload,"context":opened["managed_tab"]["context"]},409)
                    fresh=get("POST",query,{**capture_request,"run_key":"group-b-second-sample"})
                    tab_again=fresh["receipt"]["result"]["managed_tab"]
                    assert tab_again=={**b_tab,"reused":True}
                    assert fixture["document_requests"].count(BILI)==fixture["document_requests"].count(EDIT)==1
                    fixture["analysis_work"]="BV1zzzzzzzzz"
                    mismatch=get("POST",query,{**capture_request,"run_key":"wrong-analysis-work"})["receipt"]
                    assert mismatch["result"]["analysis"]["status"]=="analysis_work_unconfirmed",mismatch
                    assert {r["surface"] for r in mismatch["platforms"][0]["samples"]}=={"work_list"}
                    fixture["analysis_limit"]=True
                    blocked=get("POST",query,{**capture_request,"run_key":"analysis-rate-limit"})["receipt"]
                    assert blocked["result"]["analysis"]["status"]=="rate_limit",blocked
                    assert {r["surface"] for r in blocked["platforms"][0]["samples"]}=={"work_list"}
                    requests=list(fixture["document_requests"])
                    guarded=get("POST",query,{**capture_request,"run_key":"stopped-account"})["receipt"]
                    assert guarded["result"]["status"]=="account_stop" and fixture["document_requests"]==requests
                    released=get("POST",release,payload)
                    assert released["status"]=="released" and released["window_preserved"],released
                    get("POST",release,payload,409)
                    assert action("observe")["managed_tab"]["context"]==opened["managed_tab"]["context"]
                    assert fixture["keys"]==key_count and fixture["document_requests"]==requests
                    proof={"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"draft_tab":opened["managed_tab"],
                        "bili_tab":b_tab,"reread_bili":tab_again,"duplicate_write_a_rejected":True,"a_state":"attached",
                        "actual_draft_trusted_keys":key_count,"other_actor_rejected":True,
                        "bili_sample":sample,"bili_surfaces":grouped,"analysis_mismatch":mismatch,
                        "analysis_rate_limit":blocked,"stop_guard":guarded,"bili_release":released,
                        "navigations":fixture["document_requests"],"public_actions":0}
                    (folder/"verification.json").write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
                    print(folder/"verification.json")
                    return
                if mode=="short":
                    short_route=f"{API}/role-work/12/browser"
                    with sync_playwright() as pw:
                        browser,page,url=isolated_browser(pw,num)
                        try:
                            fixture["route"]=SHORT
                            page.goto(url+f"?date={DAY}&view=work")
                            page.get_by_role("textbox",name="我使用的角色名").fill(ROLE)
                            target=page.get_by_role("heading",name=re.compile(r"^#12 ·")).locator("..")
                            target.get_by_role("button",name="预留短帖专窗").click()
                            expect(target.get_by_role("button",name="启动短帖专窗")).to_be_visible()
                            target.get_by_role("button",name="启动短帖专窗").click()
                            expect(target.get_by_text("短帖编辑器",exact=False)).to_be_visible(timeout=30000)
                            target.get_by_role("button",name="填入审定短帖").click()
                            expect(target.get_by_text("正文已核对，配图待处理。")).to_be_visible(timeout=35000)
                            target.get_by_role("button",name="上传审定配图").click()
                            expect(target.get_by_text("正文与编辑器内的一张配图可见。未排期、未发布。")).to_be_visible(timeout=25000)
                            target.screenshot(path=folder/"short-ui.png")
                            assert fixture["keys"]>0 and fixture["uploads"]==1 and fixture["cover_trusted"] and fixture["submits"]==0
                            expected="62dfef6b5f446d297ed85f6b2dea11797283a28e5a9f0d6da1e2dfd4474d4e94"
                            assert sha256(b64decode(fixture["cover"].split(",",1)[1])).hexdigest()==expected
                            state=get("GET",short_route)
                            assert state["reservation"]["lane"]=="x-short" and state["short_media_attempted"]
                            gate=get("GET",f"{API}/drafts/P-20261128-02/x/x-handoff/2")["receipt"]
                            assert gate["state"]=="prepared" and not gate["planned_at"] and not gate["post_id"]
                            proof={"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"source_task":10,"publish_task":12,
                                "media":expected,"revision":2,"trusted_keys":fixture["keys"],"media_uploads":fixture["uploads"],
                                "trusted_media_event":fixture["cover_trusted"],"handoff_state":gate["state"],
                                "submits":fixture["submits"],"scope":"loopback Firefox only, through formal Role Work UI"}
                            (folder/"verification.json").write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
                            get("POST",short_route,{"action":"release","actor":ROLE,"result":"no_action","evidence":"本机短帖对照结束"})
                        finally:
                            browser.close()
                    print(folder/"verification.json")
                    return
                if mode in ("existing","same_title"):
                    approved=get("GET",f"{API}/drafts/{FACT}/x_article/prefill/2")
                    fixture.update(title=approved["title"],
                        html=render_pack(approved["body"]) if mode=="existing" else "<p>本地对照：同题不同稿</p>",
                        article_control="create",draft_rows=[(382,approved["title"]),(999,"另一份不会回传的草稿")])
                elif mode in ("unread_old","lost_receipt"):
                    fixture.update(article_control="create",draft_rows=[(400+i,"") for i in range(11)],
                        hide_create_receipt=mode=="lost_receipt")
                elif mode and mode.startswith("native"):
                    approved=get("GET",f"{API}/drafts/{FACT}/x_article/prefill/2")
                    rendered=render_pack(approved["body"])
                    first,second=re.findall(r"<p>(.*?)</p>",rendered,flags=re.S)[:2]
                    seed="<p>"+first+"</p><p>"+second[:25]+"</p>"
                    fixture.update(route=EDIT,native=True,title=approved["title"],html=seed)
                    if mode=="native_conflict":
                        fixture["html"]="<p>操作者尚未交付的其他稿件</p>"
                    elif mode=="native_unavailable":
                        fixture["broken"]=True
                assert action("start")["connected"]
                pid=get("GET",route)["reservation"]["pid"]
                def state():
                    return get("GET",route)["reservation"]
                if mode and mode.startswith("native"):
                    assert action("open")["navigation"]=="arrived"
                    wait_for(lambda: action("observe")["page"]["type"] not in ("blank","unknown"))
                    assert fixture["uploads"]==fixture["created"]==0
                    initial=action("check_layout")
                    action("layout",409)
                    if mode=="native":
                        assert initial["page"]["text_checkpoint"]["matched_blocks"]==1, initial
                        early_cover=action("apply_cover")
                        assert early_cover["layout_steps"]["cover"]=="not_dispatched" and fixture["uploads"]==0
                        progress=[]
                        for _ in range(140):
                            reply=action("resume_layout")
                            progress.append({key:reply.get(key) for key in ("layout","layout_steps")})
                            if reply.get("layout")!="resume_available":
                                (folder/"last-progress.json").write_text(json.dumps(reply,ensure_ascii=False,indent=2),encoding="utf-8")
                                break
                        assert reply["layout"]=="body_matches_cover_pending",reply
                        assert reply["page"]["text_matches"] and fixture["created"]==fixture["uploads"]==0
                        final=action("apply_cover")
                        assert final["layout"]=="page_matches",final
                        wait_for(lambda: fixture["uploads"]==1)
                        assert fixture["keys"]>0 and fixture["cover_trusted"]
                        assert sha256(b64decode(fixture["cover"].split(",",1)[1])).hexdigest()==EXPECTED_COVER
                        action("apply_cover",409)
                        preview=action("preview_layout")
                        assert preview["layout_steps"]["saved_confirmed"] is True,preview
                        assert fixture["document_requests"].count(PREVIEW)==1
                        assert fixture["document_requests"].count(EDIT)==2
                        evidence={"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"trusted_keys":fixture["keys"],"trusted_cover_input":fixture["cover_trusted"],
                            "uploads":fixture["uploads"],"creates":fixture["created"],"body_progress":progress,
                            "last_layout":final["layout"],"checkpoint":initial["page"]["text_checkpoint"],
                            "preview_reopened":preview["layout_steps"],"document_requests":fixture["document_requests"]}
                    else:
                        prior=fixture["html"]
                        refused=action("resume_layout")
                        assert refused.get("layout")==("not_matched" if mode=="native_conflict" else "editor_unconfirmed"),refused
                        assert fixture["html"]==prior and fixture["created"]==fixture["keys"]==fixture["uploads"]==0
                        evidence={key:refused.get(key) for key in ("layout","layout_steps","page")}
                    (folder/"verification.json").write_text(json.dumps(evidence,ensure_ascii=False,indent=2),encoding="utf-8")
                    get("POST",route,{"action":"release","actor":ROLE,"result":"no_action","evidence":"本机关联原稿续填对照结束"})
                    print(folder/"verification.json")
                    return
                if mode in ("unread_old","lost_receipt"):
                    observed=action("open")
                    match=observed["page"]["draft_match"]
                    assert match["state"]=="first_without_confirmed_match" and match["unread_rows"]==11,match
                    made=action("create")
                    if mode=="lost_receipt":
                        assert made["creation"]=="outcome_unknown" and fixture["created"]==1,made
                        status=get("GET",route)
                        assert status["draft_creation_pending"] and status["draft_creation_recoverable"]
                        action("create",409)
                        fixture["route"]=EDIT
                        wait_for(lambda: EDIT in fixture["document_requests"])
                        made=action("reconcile_create")
                    assert made["creation"]=="empty_draft_ready" and state()["object"]==origin+EDIT
                    action("create",409)
                    assert fixture["created"]==1 and fixture["uploads"]==0
                    proof={"mode":mode,"initial_observation":match,"new_draft":made["page"]["draft_id"],
                        "same_window":state()["pid"]==pid,"create_count":fixture["created"],"duplicate_rejected":True,
                        "reconciled_lost_receipt":mode=="lost_receipt"}
                    (folder/"verification.json").write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
                    get("POST",route,{"action":"release","actor":ROLE,"result":"no_action","evidence":"本机首建对照结束"})
                    print(folder/"verification.json")
                    return
                if mode in ("existing","same_title"):
                    notes=action("open")
                    assert notes["page"]["draft_match"]["state"]=="unique"
                    assert notes["page"]["draft_match"]["visible_rows"]==2
                    assert notes["page"]["draft_match"]["structure"]["nearby_titles"]==2,notes
                    assert "另一份不会回传的草稿" not in json.dumps(notes,ensure_ascii=False)
                    assert notes["page"]["new_draft_control"] is True
                    refused=action("create")
                    assert refused["creation"]=="not_dispatched" and fixture["created"]==0
                    existing=action("open_match")
                    updated=state()
                    if mode=="existing":
                        assert existing["matching_draft"]=="verified_existing",existing
                        assert updated["object"]==origin+EDIT and updated["pid"]==pid
                        assert action("observe")["page"]["title"]==approved["title"]
                    else:
                        assert existing["matching_draft"]=="opened_unconfirmed",existing
                        assert updated["object"]==origin+HOME and updated["pid"]==pid
                        assert "同题不同稿" not in json.dumps(existing,ensure_ascii=False)
                    assert fixture["created"]==0 and fixture["uploads"]==0
                    proof={"mode":mode,"matched_rows":notes["page"]["draft_match"],"readback":existing,
                        "bound_object":updated["object"],"create_count":fixture["created"],"uploads":fixture["uploads"]}
                    (folder/"verification.json").write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
                    get("POST",route,{"action":"release","actor":ROLE,"result":"no_action","evidence":"本机匹配对照结束"})
                    print(folder/"verification.json")
                    return
                with sync_playwright() as pw:
                    browser,page,url=isolated_browser(pw,num)
                    try:
                        page.goto(url+f"?date={DAY}&view=work")
                        page.get_by_role("textbox",name="我使用的角色名").fill(ROLE)
                        task=page.get_by_role("heading",name=re.compile(r"^#8 ·")).locator("..")
                        href=task.get_by_role("link",name="打开关联稿件").get_attribute("href")
                        assert href==f"/?date={DAY}&fact={FACT}&channel=x_article",href
                        def reply_to(response, action_name):
                            return response.url==base+route+"/draft" and response.request.method=="POST" and \
                                response.request.post_data_json["action"]==action_name
                        with page.expect_response(lambda r:reply_to(r,"open")) as opening:
                            task.get_by_role("button",name="打开本单编辑器").click()
                        opening_data=opening.value.json()["page"]
                        assert opening_data["type"]=="articles_home_unconfirmed"
                        assert opening_data["home_observation"]["heading"]=="文章"
                        assert opening_data["home_observation"]["controls"]==[
                            {"label":"写文章","available":True,"recognized":False}]
                        assert opening_data["home_observation"]["visible_draft_links"]==0
                        expect(task.get_by_text("已到 Articles · 未识别草稿列表",exact=False)).to_be_visible()
                        expect(task.get_by_role("button",name="准备空白新稿")).to_have_count(0)
                        assert fixture["created"]==0
                        fixture["article_control"]="create"
                        wait_for(lambda: action("observe")["page"].get("new_draft_control"))
                        risk=action("observe")["page"]["draft_match"]
                        assert risk["state"]=="loading" and risk["visible_rows"]==0 and not risk["structure"]["has_explicit_empty_state"]
                        assert action("create")["creation"]=="not_dispatched" and fixture["created"]==0
                        fixture["empty_verified"]=True
                        wait_for(lambda: action("observe")["page"]["draft_match"]["state"]=="not_found_visible")
                        task.get_by_role("button",name="读取本单草稿").click()
                        with page.expect_response(lambda r:reply_to(r,"create")) as creation:
                            task.get_by_role("button",name="准备空白新稿").click()
                        made=creation.value.json()
                        assert made["creation"]=="empty_draft_ready",made
                        assert state()["object"]==origin+EDIT and state()["pid"]==pid
                        action("allow_submit",409,account_confirmed=True,cover_confirmed=True)
                        with page.expect_response(lambda r:reply_to(r,"layout")) as pending:
                            task.get_by_role("button",name="装版审定稿").click()
                        initial=pending.value.json()
                        (folder/"layout-response.json").write_text(json.dumps({
                            "result":initial,"fixture_title_present":bool(fixture["title"]),
                            "fixture_html_present":bool(fixture["html"]),"fixture_uploads":fixture["uploads"]},
                            ensure_ascii=False,indent=2),encoding="utf-8")
                        assert pending.value.status==200 and initial.get("layout")=="page_matches",(pending.value.status,initial)
                        expect(task.get_by_text("平台可见标题、正文结构已核齐。",exact=False)).to_be_visible(timeout=30000)
                        expect(task.get_by_text("本次稿件：#7 · 第 2 版")).to_be_visible()
                        task.screenshot(path=folder/"layout-ui.png")
                    finally:
                        browser.close()
                checked=action("check_layout")
                assert checked["layout"]=="page_matches" and checked["page"]["title"]==fixture["title"]
                assert checked["package"]["source_task"]==7 and checked["package"]["revision"]==2
                assert checked["package"]["cover"]==EXPECTED_COVER and fixture["uploads"]==1
                assert sha256(b64decode(fixture["cover"].split(",",1)[1])).hexdigest()==EXPECTED_COVER
                assert all(tag in fixture["html"] for tag in ("<h2>","<ol>","<ul>","<p>"))
                action("layout",409)
                action("allow_submit",409,account_confirmed=True,cover_confirmed=False)
                release=action("allow_submit",account_confirmed=True,cover_confirmed=True)
                assert release["delivery"]["state"]=="manual_submit_authorized"
                action("allow_submit",409,account_confirmed=True,cover_confirmed=True)
                assert action("reconcile")["delivery"]["state"]=="awaiting_reconciliation"
                fixture["published"]=datetime.now(timezone.utc).isoformat()
                fixture["route"]=PUBLIC
                wait_for(lambda: PUBLIC in fixture["document_requests"])
                wrong=action("reconcile")
                assert wrong["delivery"]["state"]=="awaiting_reconciliation"
                fixture["route"]=EDIT
                wait_for(lambda: fixture["document_requests"][-1]==EDIT)
                fixture["author"]="ymtuanlive"
                fixture["route"]=PUBLIC
                wait_for(lambda: fixture["document_requests"][-1]==PUBLIC)
                result=wait_for(lambda: (data if (data:=action("reconcile"))["delivery"]["state"]=="verified" else None))
                assert action("reconcile")["delivery"]["public_url"]==result["delivery"]["public_url"]
                stored=get("GET",f"{API}/drafts/{FACT}/x_article/x-handoff/2")["receipt"]
                assert stored["state"]=="text_verified_media_pending" and stored["url"]==result["delivery"]["public_url"]
                proof={"scope":"loopback only; Qoder #7 package 2 and #8 replayed from formal SQLite backup",
                       "binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"package":checked["package"],
                       "draft":made["page"]["draft_id"],"same_window":state()["pid"]==pid,"uploads":fixture["uploads"],
                       "create_count":fixture["created"],"cover_hash_verified_from_fixture_ingress":True,
                       "heading_count":fixture["html"].count("<h2>"),"ordered_lists":fixture["html"].count("<ol>"),
                       "unordered_lists":fixture["html"].count("<ul>"),"formal_gate":release["delivery"],
                       "wrong_account_rejected":True,"receipt":stored,"duplicate_rejected":True,
                       "publish_task_href":href,"unconfirmed_home_observation":opening_data,"zero_rows_guard":risk}
                (folder/"verification.json").write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
                get("POST",route,{"action":"release","actor":ROLE,"result":"no_action","evidence":"本机隔离回放结束"})
                time.sleep(.5)
            finally:
                service.terminate()
                service.wait(timeout=8)
    print(folder/"verification.json")


if __name__=="__main__":
    main(sys.argv[1] if len(sys.argv)>1 else None)
