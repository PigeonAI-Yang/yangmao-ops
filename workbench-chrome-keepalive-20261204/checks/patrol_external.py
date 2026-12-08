"""Check the dated original patrol records and the existing task cards on loopback."""
from hashlib import sha256
import json
from pathlib import Path
from tempfile import mkdtemp

from playwright.sync_api import expect, sync_playwright
from operations import BIN, ROOT, SITE, isolated_browser, port, request, server


ADMIN="/api/task-admin"
TODAY="2026-11-29"
PRIOR="2026-11-27"
MORNING="oversight_morning"
NIGHT="oversight_night"
EVENING="oversight_evening"


def main():
    folder=Path(mkdtemp(prefix="patrol-external-",dir=ROOT/"state"))
    docs=Path("docs/operations/runs")
    originals={date:(SITE/docs/date/"patrol.md").read_bytes() for date in (PRIOR,TODAY)}
    for date,raw in originals.items():
        path=folder/"site"/docs/date/"patrol.md"
        path.parent.mkdir(parents=True)
        path.write_bytes(raw)
    n=port()
    proof={}
    with server(folder/"work.sqlite3",n,folder/"site"):
        call=request(n)
        tasks={t["id"]:t for t in call("GET",ADMIN)["tasks"]}
        for date,task,time,contains in [(TODAY,MORNING,"10:30","统筹核对"),
                                        (PRIOR,MORNING,"10:30","已对照"),
                                        (PRIOR,NIGHT,"21:30","已回查")]:
            result=call("GET",f"{ADMIN}/{task}/external-result?date={date}")
            assert result["artifact_date"]==date and result["artifact_at"]==f"{date}T{time}:00+08:00",result
            assert result["executor"]=="统筹" and result["status"]=="reported"
            assert not result["clock_run_verified"] and not result["controlled_by_workbench"]
            text=call("GET",result["artifact_href"]).decode()
            assert contains in text and time in text
            original=originals[date].decode("utf-8-sig").splitlines()
            assert all(line in original for line in text.splitlines())
            if task==MORNING:
                assert "21:30 晚巡。" not in text and "17:29 日报交接：" not in text
            else:
                assert "10:30 北京时间。" not in text and "21:38 站主退回" not in text
            proof[f"{date}/{task}"]={"result":result,"excerpt_sha256":sha256(text.encode()).hexdigest()}
        today=call("GET",f"{ADMIN}/{MORNING}/external-result")
        assert today==tasks[MORNING]["external_result"] and tasks[MORNING]["last_artifact"]["href"]==today["artifact_href"]
        assert not tasks[MORNING]["last_actual_run"] and not tasks[MORNING]["controllable"]
        assert not tasks[NIGHT].get("external_result") and tasks[NIGHT]["last_actual_run"] is None
        assert tasks[NIGHT]["last_artifact"]["date"]==PRIOR and "非今日" in tasks[NIGHT]["last_artifact"]["label"]
        for date,task in [(TODAY,NIGHT),(TODAY,EVENING),(PRIOR,EVENING),("2026-11-28",MORNING)]:
            call("GET",f"{ADMIN}/{task}/external-result?date={date}",status=404)
            call("GET",f"{ADMIN}/patrol-original/{date}/{task}",status=404)
        call("GET",f"{ADMIN}/{NIGHT}/external-result",status=404)
        with sync_playwright() as pw:
            browser,page,base=isolated_browser(pw,n)
            try:
                page.goto(base+"?view=task-admin")
                morning=page.get_by_role("region",name="晨间巡检",exact=True)
                expect(morning).to_contain_text("本台未执行")
                expect(morning).to_contain_text("2026-11-29 10:30 晨巡有原记录")
                expect(morning.get_by_role("link",name="查看原晨巡记录 ↗")).to_have_attribute("href",today["artifact_href"])
                night=page.get_by_role("region",name="夜间巡检",exact=True)
                expect(night).to_contain_text("未取得原作业回执")
                expect(night.get_by_role("link",name="查看上次原晚巡记录（非今日） ↗")).to_have_attribute("href",tasks[NIGHT]["last_artifact"]["href"])
            finally:
                browser.close()
        # A mentioned time with planned language is not evidence of a performed patrol.
        missing=folder/"site"/docs/TODAY/"patrol.md"
        missing.write_bytes(originals[TODAY]+"\n21:30 晚巡。计划晚间核对。\n".encode())
        call("GET",f"{ADMIN}/{NIGHT}/external-result?date={TODAY}",status=404)
    assert all((SITE/docs/date/"patrol.md").read_bytes()==raw for date,raw in originals.items())
    path=folder/"verification.json"
    path.write_text(json.dumps({"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"records":proof,
        "night_card_prior_link":tasks[NIGHT]["last_artifact"],"missing_slots_404":True,"ui_verified":True,
        "originals_unchanged":True,"execution_triggered":False},ensure_ascii=False,indent=2),encoding="utf-8")
    print(path)


if __name__=="__main__":
    main()
