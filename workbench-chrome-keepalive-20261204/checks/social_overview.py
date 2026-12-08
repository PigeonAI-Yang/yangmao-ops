"""Read real archived/copy data, then check empty and observed zero on loopback."""
import json
import sqlite3
from hashlib import sha256
from pathlib import Path
from tempfile import mkdtemp

from operations import BIN, ROOT, port, request, server


def main():
    folder = Path(mkdtemp(prefix="social-overview-", dir=ROOT/"state"))
    db = folder/"verification.sqlite3"
    with sqlite3.connect(f"file:{ROOT.as_posix()}/state/ops.sqlite3?mode=ro", uri=True) as original:
        with sqlite3.connect(db) as copy:
            original.backup(copy)
    num = port()
    call = request(num)
    endpoint = "/api/social-overview?date=2026-11-28&days="
    with server(db, num):
        real = call("GET", endpoint+"7")
        assert real["range"] == {"from":"2026-11-22","to":"2026-11-28","days":7,"end_inclusive":True}
        x,bili,yt,*rest = real["platforms"]
        assert [p["id"] for p in real["platforms"]] == [
            "x","bilibili","youtube","wechat","douyin","xiaohongshu","wechat_official"]
        assert x["account_metrics"][0]["latest"]["value"] == 1457, x["account_metrics"]
        assert bili["account_metrics"][0]["latest"]["value"] == 7, bili["account_metrics"]
        assert any(s["work_id"]=="2126322833676792270" and s["metric"]=="x_video_views"
                   and s["value"]==249 for s in x["work_metrics"]["observations"]), x["work_metrics"]
        assert any(s["work_id"]=="BV1841tztEE3" and s["metric"]=="bilibili_public_plays"
                   and s["value"]==122 and s["observed_at"] is None
                   for s in bili["work_metrics"]["observations"]), bili["work_metrics"]
        assert bili["work_metrics"]["creator_state"]=="no_samples",bili
        assert any(w["id"]=="BV1841tztEE3" and w["url"].rstrip("/")=="https://www.bilibili.com/video/BV1841tztEE3"
                   for w in bili["work_metrics"]["works"]),bili
        published = call("GET","/api/timeline")
        for p in (x,bili):
            for work in p["works"]["items"]:
                assert any(work["url"]==r["url"] and work["published_at"]==r["published_at"]
                           for d in published for r in d["publications"])
        assert bili["works"]["no_new_evidence"], bili
        assert all(p["integration"]=="not_integrated" and p["account_metrics"][0]["latest"] is None
                   and p["work_metrics"]["observations"]==[] for p in (yt,*rest))
        assert call("GET",endpoint+"30")["range"]["from"]=="2026-10-30"
        assert call("GET",endpoint+"90")["range"]["from"]=="2026-08-31"
        call("GET",endpoint+"8",status=400)
        call("GET","/api/social-overview?date=2026-11-31",status=400)
        empty = call("GET","/api/social-overview?date=2000-01-07")
        assert empty["platforms"][0]["work_metrics"]["state"]=="no_samples"
        assert empty["platforms"][0]["works"]["state"]=="unknown"
        day29 = call("GET","/api/social-overview?date=2026-11-29")
        runs=day29["platforms"][1]["runs"]
        assert any(r["id"]=="manual-bili-typingmind-shared-first" and r["state"]=="partial"
                   and r["result"]=="account_unconfirmed" for r in runs),runs
        offers=next(t for t in call("GET","/api/task-admin")["tasks"] if t["id"]=="offers")
        assert offers["owner"]=="权益岗（Swe2-执行-中转站收录）" and not offers["controllable"],offers
        assert offers["schedule"]["text"]=="07:30",offers
        (folder/"real-overview.json").write_text(json.dumps(day29,ensure_ascii=False,indent=2),encoding="utf-8")

    test_site = folder/"zero-fixture"
    day = "2026-11-28"
    run = test_site/"docs"/"operations"/"runs"/day
    run.mkdir(parents=True)
    public_url="https://space.bilibili.com/3747586991197374/upload/video"
    (run/"bilibili-close-2345-submissions.json").write_text(json.dumps({
        "success":True,"url":public_url,"final_url":public_url,"fetched_at":day+"T23:45:00+08:00",
        "clean_text":"投稿\n粉丝数\n0\n视频",
    },ensure_ascii=False),encoding="utf-8")
    # Real public zero, but no evidence about whether any work exists.
    with server(folder/"zero.sqlite3", num, site=test_site):
        p = call("GET",endpoint+"7")["platforms"][1]
        assert p["account_metrics"][0]["latest"]["value"]==0, p
        assert p["account_metrics"][0]["change_between_samples"] is None
        assert p["works"]["state"]=="unknown" and p["work_metrics"]["state"]=="no_samples",p
    (folder/"verification.json").write_text(json.dumps({
        "binary_sha256":sha256(BIN.read_bytes()).hexdigest(),
        "real_samples":"real-overview.json","archive_range":real["range"],
        "x_and_bilibili_metrics":"retained source, exact timestamps when present and work identity",
        "observed_zero_fixture":p,"other_platforms":"missing, not zero",
        "offers_actual":offers["owner"],"no_remote_requests":True
    },ensure_ascii=False,indent=2),encoding="utf-8")
    print(folder/"verification.json")


if __name__=="__main__":
    main()
