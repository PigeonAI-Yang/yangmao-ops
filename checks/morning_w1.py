"""Verify the W1 product workflow against unchanged archive and local-only HTTP."""
from collections import Counter
from contextlib import ExitStack, contextmanager
from datetime import datetime, timedelta
from hashlib import sha256
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import mkdtemp
from threading import Event, Thread
import json
import subprocess
import time

from operations import CN, ROOT, port, request
from role_versions import ASSETS, BIN

DAY="2026-11-29"
SITE=ROOT.parent/"yangmao-web"


def fp(raw):
    return sha256(raw).hexdigest()


def wait(read, seconds=20):
    limit=time.monotonic()+seconds
    while time.monotonic()<limit:
        if result:=read(): return result
        time.sleep(.15)
    raise AssertionError("W1 未在验收窗内到达预期状态")


@contextmanager
def bench(folder, site, fixture=False, number=None):
    folder.mkdir(exist_ok=True,parents=True)
    db=folder/"w1.sqlite3"
    number=number or port()
    extra=["--w1-fixture"] if fixture else []
    with subprocess.Popen([BIN,"serve","--site",site,"--db",db,"--port",str(number),"--assets",ASSETS,*extra],
                          cwd=ROOT,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,
                          creationflags=subprocess.CREATE_NO_WINDOW) as service:
        try:
            def online():
                if service.poll() is not None:
                    raise AssertionError(service.stderr.read().decode("utf-8"))
                try:
                    request(number)("GET","/api/days")
                    return True
                except OSError: return False
            wait(online)
            yield number,request(number),service
        finally:
            if service.poll() is None: service.terminate()
            service.wait(timeout=8)


def archive(folder):
    run=SITE/"docs/operations/runs"/DAY/"first-pass/morning"
    old=SITE/"docs/operations/sources/official/raw"/(DAY+"-morning")/"index.json"
    source=[run/"w1-queue.json",old]
    hashes={str(path):fp(path.read_bytes()) for path in source}
    selection,index=(json.loads(path.read_text(encoding="utf-8-sig")) for path in source)
    with bench(folder,SITE) as (number,call,_):
        path=f"/api/days/{DAY}/morning-w1"
        call("POST",path,{"action":"accept_release"},409)
        view=call("POST",path,{"action":"import_archive"})
        assert call("POST",path,{"action":"import_archive"})==view
        info=view["summary"]
        assert info["queue_url_groups"]==len(selection["public_reads"])==112
        assert info["queue_source_ids"]==sum(len(x["source_ids"]) for x in selection["public_reads"])==120
        assert info["queue_kind"]=="refresh_only" and not info["opening_confirmed"]
        assert not any(g["eligible_for_release"] for g in view["groups"])
        assert info["archive_url_groups"]==index["public_urls"]==185
        assert info["archive_registered_rows"]==len(view["sources"])==344
        assert all(group["state"]=="legacy_owned" and group["result"] is None for group in view["groups"])
        actual={row["id"]:row for row in view["sources"]}
        for row in index["by_source"]:
            assert actual[row["id"]]["archive"]==row,row["id"]
        assert actual["S01"]["disposition"]=="protected_stop"
        assert actual["filmora-pricing"]["disposition"]=="not_read"
        assert actual["openai-chatgpt-sites-hosting"]["disposition"]=="transport_failed"
        proof=next(x for x in actual.values() if x["disposition"]=="read" and x["evidence"])
        archived=call("GET",f"/api/days/{DAY}/native-material/{proof['evidence']}")
        file=SITE/proof["archive"]["observation"]["file"]
        assert archived==file.read_bytes()
        call("POST",path,{"action":"claim","group":view["groups"][0]["id"],"actor":"采集"},409)
    assert hashes=={str(path):fp(path.read_bytes()) for path in source}
    return {"summary":info,"hashes":hashes,"states":dict(Counter(x["disposition"] for x in actual.values())),
        "original_readback":{"source":proof["id"],"sha256":fp(archived),"bytes":len(archived)},
        "no_request_or_claim":True}

def frozen_opening(folder):
    run=Path("docs/operations/runs")/DAY/"first-pass/morning"
    raw=Path("docs/operations/sources/official/raw")
    index=raw/(DAY+"-morning")/"index.json"
    frozen=ROOT/"state/coo-w1-opening-flfvrij4/site"/run/"w1-queue.json"
    archive_sha=fp(frozen.read_bytes())
    assert archive_sha=="29c51f5fe344ba96b3dac86079238ffc2ccccb4b56fe82efa1ce0bc6f34c7d0a"
    prior=raw/"2026-11-28-morning/morning-00eaf917ab1113cf.json"
    url="https://developers.openai.com/api/docs/pricing"
    site=folder/"site"
    def save(rel,content):
        p=site/rel
        p.parent.mkdir(exist_ok=True,parents=True)
        p.write_bytes(content)
    save(run/"w1-opening-queue.json",frozen.read_bytes())
    path=f"/api/days/{DAY}/morning-w1"
    def group(view):
        return next(row for row in view["groups"] if row["url"]==url)
    with bench(folder/"before",site) as (_,call,_):
        opening=call("POST",path,{"action":"import_archive"})
        assert opening["summary"]["queue_url_groups"]==185 and opening["summary"]["queue_source_ids"]==242
        assert opening["archive_sha256"] is None and opening["opening_reference_current"]
        before=group(opening)
        assert before["eligible_for_release"] and before["archive_gate"] is None,before
        save(prior,(SITE/prior).read_bytes())
        after=group(call("GET",path))
        assert not after["eligible_for_release"] and after["archive_gate"]["http_status"]==403,after
        assert after["archive_gate"]["sha256"]==fp((SITE/prior).read_bytes())
        call("POST",path,{"action":"claim","group":after["id"],"actor":"采集"},409)
    with bench(folder/"prior_at_import",site) as (_,call,_):
        proof=call("POST",path,{"action":"import_archive"})
        assert proof["archive_sha256"] is None
        assert group(proof)==after and not group(proof)["eligible_for_release"]
        s01=next(s for s in proof["sources"] if s["id"]=="S01")
        assert s01["disposition"]=="protected_stop" and s01["original_outcome"] is None and s01["evidence"] is None,s01
    save(run/"w1-queue.json",(SITE/run/"w1-queue.json").read_bytes())
    save(index,(SITE/index).read_bytes())
    ix=json.loads((SITE/index).read_text(encoding="utf-8-sig"))
    for locator in {(r.get("observation") or {}).get("file") for r in ix["by_source"]} - {None}:
        rel=Path(locator)
        assert not rel.is_absolute() and ".." not in rel.parts
        save(rel,(SITE/rel).read_bytes())
    with bench(folder/"complete_archive",site) as (_,call,_):
        full=call("POST",path,{"action":"import_archive"})
        info=full["summary"]
        assert full["queue_sha256"]==archive_sha and info["opening_confirmed"]
        assert (info["queue_url_groups"],info["refresh_url_groups"],info["queue_source_ids"],info["refresh_source_ids"])==(185,112,242,120),info
        assert info["opening_members_reclassified_reuse"]=={"read":107,"partial":15},info
        assert not group(full)["eligible_for_release"]
        call("POST",path,{"action":"accept_release"},409)
        partials=[r for r in full["sources"] if r["disposition"]=="partial"]
        example=next(row for row in partials if row["evidence"])
        blob=call("GET",f"/api/days/{DAY}/native-material/{example['evidence']}")
        assert json.loads(blob)["outcome"]=="partial"
    # The summary claims both a read and a stop here; without originals it proves neither.
    missing=folder/"missing-site"
    (missing/run).mkdir(parents=True)
    (missing/run/"w1-opening-queue.json").write_bytes(frozen.read_bytes())
    (missing/index).parent.mkdir(parents=True)
    (missing/index).write_bytes((SITE/index).read_bytes())
    with bench(folder/"index_without_raw",missing) as (_,call,_):
        unverified=call("POST",path,{"action":"import_archive"})
        s01=next(s for s in unverified["sources"] if s["id"]=="S01")
        assert s01["disposition"]=="unverified_archive" and s01["evidence"] is None,s01
        assert group(unverified)["archive_gate"]["reason"]=="unverified_archive"
        assert "read" not in unverified["summary"]["archive_dispositions"]
    return {"opening_sha256":archive_sha,"without_index_or_prior":before,
        "prior_original_gate":after,"s01_without_original":group(unverified),
        "opening_and_refresh":info,"original_partial_confirmed":True,"requests_to_original_sites":0}


@contextmanager
def sandbox(traffic):
    interrupt=Event()
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            traffic.append(self.path)
            if self.path=="/interrupt":
                interrupt.wait(timeout=10)
                self.close_connection=True
                return
            code,body={
                "/ok":(200,b"<h1>official marker</h1>"),
                "/partial":(200,b"<h1>publisher page without matching terms</h1>"),
                "/moved":(302,b""),
                "/denied":(403,b""),
                "/legacy":(200,b"<h1>owned by legacy</h1>")
            }.get(self.path,(500,b"must not be requested"))
            self.send_response(code)
            if code==302:self.send_header("Location","/never-follow")
            self.send_header("Content-Length",str(len(body)))
            self.end_headers()
            try:self.wfile.write(body)
            except OSError:pass
        def log_message(self,*args): pass
    with ThreadingHTTPServer(("127.0.0.1",0),Handler) as server:
        Thread(target=server.serve_forever,daemon=True).start()
        try: yield f"http://127.0.0.1:{server.server_port}",interrupt
        finally: interrupt.set();server.shutdown()


def fixture(folder):
    day=datetime.now(CN).date().isoformat()
    api=f"/api/days/{day}"
    path=api+"/morning-w1"
    traffic=[]
    site=folder/"site"
    run=site/"docs/operations/runs"/day/"first-pass/morning"
    run.mkdir(parents=True)
    with ExitStack() as stack:
        one,_=stack.enter_context(sandbox(traffic))
        block,_=stack.enter_context(sandbox(traffic))
        dying,respond=stack.enter_context(sandbox(traffic))
        dead=f"http://127.0.0.1:{port()}"
        wanted=[
            (one+"/ok",["office-main","office-alias"]),
            (one+"/partial",["office-partial"]),
            (one+"/moved",["office-moved"]),
            (block+"/denied",["office-denied"]),
            (block+"/same-origin-stop",["office-still-held"]),
            (dead+"/transport",["office-transport"]),
            (dying+"/interrupt",["office-interrupted"]),
            (one+"/legacy",["office-legacy"]),
        ]
        plan={"as_of_beijing":datetime.now(CN).isoformat(),
            "results":[{"id":k,"url":url,"public_read":True,"selection":"selected"} for url,ids in wanted for k in ids],
            "public_reads":[{"url":url,"source_ids":ids} for url,ids in wanted]}
        queue=run/"w1-queue.json"
        queue.write_text(json.dumps(plan),encoding="utf-8")
        release_path=run/"w1-native-release.json"
        delegation={"date":day,"workflow":"information-morning","lane":"W1","previous_owner":"legacy-w1","next_owner":"yangmao-ops",
            "role":"采集","released_by":"隔离旧班操作者","released_at":datetime.now(CN).isoformat(),
            "queue_sha256":fp(queue.read_bytes()),"legacy_stopped_for_groups":True,
            "groups":[{"url":u,"source_ids":ids,"markers":["official marker"]} for u,ids in wanted[:-1]],
            "legacy_remaining_urls":[one+"/legacy"]}
        def write(doc):
            release_path.write_text(json.dumps(doc,ensure_ascii=False),encoding="utf-8")
        def by_url(view):
            return {r["url"]:r for r in view["groups"]}
        with bench(folder,site,True) as (number,call,service):
            initial=by_url(call("POST",path,{"action":"import_archive"}))
            action=lambda url,actor="采集": {"action":"claim","group":initial[url]["id"],"actor":actor}
            assert traffic==[] and all(r["state"]=="legacy_owned" for r in initial.values())
            call("POST",path,action(one+"/ok"),409)
            call("POST",path,{"action":"accept_release"},409)
            write({**delegation,"legacy_remaining_urls":[one+"/legacy",one+"/ok"]})
            call("POST",path,{"action":"accept_release"},409)
            write({**delegation,"groups":[{**delegation["groups"][0],"source_ids":["office-main"]},*delegation["groups"][1:]]})
            call("POST",path,{"action":"accept_release"},409)
            first_only={**delegation,"groups":delegation["groups"][:1],
                "legacy_remaining_urls":[url for url,_ in wanted[1:]]}
            write(first_only)
            first_release=call("POST",path,{"action":"accept_release"})
            assert by_url(first_release)[one+"/ok"]["state"]=="released"
            assert set(first_release["legacy_remaining_urls"])=={url for url,_ in wanted[1:]}
            second={**delegation,"groups":delegation["groups"][1:]}
            write(second)
            call("POST",path,action(one+"/ok"))
            waiting=wait(lambda: (r if (r:=by_url(call("GET",path))[one+"/ok"])["result"] else None))
            assert waiting["state"]=="claimed" and waiting["result"]["request_sent"] is False and not traffic
            released_view=call("POST",path,{"action":"accept_release"})
            released=by_url(released_view)
            assert released_view["legacy_remaining_urls"]==[one+"/legacy"]
            assert released_view["accepted_release_sha256"]!=first_release["accepted_release_sha256"]
            assert released[one+"/legacy"]["state"]=="legacy_owned"
            assert call("POST",path,{"action":"accept_release"})["groups"]
            call("POST",path,action(one+"/legacy"),409)
            call("POST",path,action(one+"/ok","写手"),409)
            for url,_ in wanted[:-2]:
                call("POST",path,action(url))
                call("POST",path,action(url))
            def complete():
                v=by_url(call("GET",path))
                return v if all(v[url]["state"]=="settled" for url,_ in wanted[:-2]) else None
            settled=wait(complete)
            expected=["read","partial","not_read","denied","protected_stop","transport_failed"]
            assert [settled[url]["result"]["outcome"] for url,_ in wanted[:-2]]==expected,settled
            assert settled[block+"/same-origin-stop"]["result"]["request_sent"] is False
            material_day=call("GET",api)
            materials=material_day["native_material"]
            assert len(materials)==2 and any(row["id"]=="w1-official-native" and row["role"]=="采集" for row in material_day["inbox"])
            assert sorted(r["source"] for r in materials)==["office-alias、office-main","office-partial"]
            for m in materials:
                raw=call("GET",api+"/native-material/"+m["id"])
                assert fp(raw)==m["sha256"] and m["mode"]=="fixture"
            assert call("GET","/api/days")==[day]
            call("POST",path,action(dying+"/interrupt"))
            wait(lambda:traffic.count("/interrupt")==1)
            lost=by_url(call("GET",path))[dying+"/interrupt"]
            assert lost["state"]=="in_flight" and lost["started_at"]
            old_pid=service.pid
            service.terminate()
            service.wait(timeout=8)
            respond.set()
        with bench(folder,site,True,number) as (_,call,service):
            def interruption():
                row=by_url(call("GET",path))[dying+"/interrupt"]
                return row if row["state"]=="settled" else None
            end=wait(interruption)
            assert end["result"]["outcome"]=="interrupted" and end["result"]["request_sent"] is None
            call("POST",path,action(dying+"/interrupt"))
            call("POST",path,action(one+"/ok"))
            new_pid=service.pid
        old_connector=HTTPConnection("127.0.0.1",int(one.rsplit(":",1)[1]),timeout=4)
        try:
            old_connector.request("GET","/legacy")
            old_reply=old_connector.getresponse()
            assert old_reply.status==200
            old_reply.read()
        finally:old_connector.close()
        assert Counter(traffic)==Counter(["/ok","/partial","/moved","/denied","/interrupt","/legacy"]),traffic
        return {"legacy_fixture_owned":one+"/legacy","moved":[u for u,_ in wanted[:-1]],"requests":traffic,
            "groups":[settled[url] for url,_ in wanted[:-2]],"materials":materials,
            "interrupted":{"before_restart":lost,"after_restart":end,"pids":[old_pid,new_pid]},
            "split_verified":True,"unreleased_wrong_role_and_overlap_refused":True,
            "incremental_transfer":{"first":first_release["accepted_release_sha256"],
                "second":released_view["accepted_release_sha256"],"awaiting_accept":waiting}}

def protection_boundaries(folder):
    stamp=datetime.now(CN)
    day=stamp.date().isoformat()
    previous=stamp-timedelta(days=1)
    site=folder/"site"
    raw=site/"docs/operations/sources/official/raw"/(previous.date().isoformat()+"-morning")
    raw.mkdir(parents=True)
    run=site/"docs/operations/runs"/day/"first-pass/morning"
    run.mkdir(parents=True)
    path=f"/api/days/{day}/morning-w1"
    traffic=[]
    with sandbox(traffic) as (base,_):
        urls=[base+"/"+s for s in ("before-release","before-claim","before-request")]
        ids=["boundary-"+str(i) for i in range(3)]
        def drop_hold(i):
            (raw/f"morning-{fp(urls[i].encode())[:16]}.json").write_text(json.dumps({
                "url":urls[i],"source_ids":[ids[i]],"observed_at":previous.isoformat(),
                "outcome":"access_denied","http_status":403}),encoding="utf-8")
        plan={"as_of_beijing":stamp.isoformat(),
              "results":[{"id":key,"url":url,"public_read":True} for url,key in zip(urls,ids)],
              "public_reads":[{"url":url,"source_ids":[key]} for url,key in zip(urls,ids)]}
        encoded=json.dumps(plan).encode()
        (run/"w1-queue.json").write_bytes(encoded)
        release=run/"w1-native-release.json"
        def doc(i,retained):
            return {"date":day,"workflow":"information-morning","lane":"W1","previous_owner":"legacy-w1","next_owner":"yangmao-ops",
                    "role":"采集","released_by":"回环验收","released_at":stamp.isoformat(),"queue_sha256":fp(encoded),"legacy_stopped_for_groups":True,
                    "groups":[{"url":urls[j],"source_ids":[ids[j]],"markers":["official marker"]} for j in i],
                    "legacy_remaining_urls":[urls[j] for j in retained]}
        with bench(folder,site,True) as (_,call,_):
            imported=call("POST",path,{"action":"import_archive"})
            assert all(g["eligible_for_release"] for g in imported["groups"])
            drop_hold(0)
            release.write_text(json.dumps(doc([0],[1,2])),encoding="utf-8")
            refused=call("POST",path,{"action":"accept_release"},409)
            assert "protected_stop" in refused["error"],refused
            release.write_text(json.dumps(doc([1,2],[0])),encoding="utf-8")
            approved=call("POST",path,{"action":"accept_release"})
            by_url={g["url"]:g for g in approved["groups"]}
            drop_hold(1)
            blocked=call("POST",path,{"action":"claim","group":by_url[urls[1]]["id"],"actor":"采集"},409)
            assert "protected_stop" in blocked["error"],blocked
            held_id=by_url[urls[2]]["id"]
            accepted=release.read_bytes()
            release.write_bytes(accepted+b"\n")
            call("POST",path,{"action":"claim","group":held_id,"actor":"采集"})
            def row():
                return next(g for g in call("GET",path)["groups"] if g["id"]==held_id)
            waiting=wait(lambda:(r if (r:=row())["result"] and r["state"]=="claimed" else None))
            assert waiting["result"]["request_sent"] is False
            drop_hold(2)
            release.write_bytes(accepted)
            stopped=wait(lambda:(r if (r:=row())["state"]=="settled" else None))
            assert stopped["result"]["outcome"]=="protected_stop" and stopped["result"]["request_sent"] is False
            assert stopped["started_at"] is None and traffic==[]
    return {"before_release":refused,"before_claim":blocked,"before_send":stopped,"traffic":traffic}


def main():
    target=Path(mkdtemp(prefix="morning-w1-check-",dir=ROOT/"state"))
    original=archive(target/"archive")
    opening=frozen_opening(target/"frozen-opening")
    local=fixture(target/"loopback")
    boundaries=protection_boundaries(target/"protection")
    receipt=target/"verification.json"
    receipt.write_text(json.dumps({"binary_sha256":fp(BIN.read_bytes()),"archive":original,"opening":opening,"fixture":local,"protection":boundaries},
        ensure_ascii=False,indent=2),encoding="utf-8")
    print(receipt)


if __name__=="__main__":
    main()
