"""Read the X history through the actual overview endpoint, with no platform traffic."""
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import shutil
from tempfile import mkdtemp

from operations import BIN, ROOT, SITE, port, request, server

DAY = "2026-11-27"
NEXT = "2026-11-28"
TYPING = "2126322833676792270"
MAGI = "2125608220341448999"
GLM = "2124795226183074108"
FILES = ["x-video-analytics.json", "x-post-views.json", "close.md"]
METRICS = {
    "x_impressions": "展示量", "x_video_views": "浏览量", "x_unique_views": "独立浏览量",
}


def write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")


def source(site, day):
    return site / "docs/operations/runs" / day


def data(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def overview(call, date):
    result = call("GET", f"/api/social-overview?date={date}&days=7")
    return next(p for p in result["platforms"] if p["id"] == "x")["work_metrics"]


def selected(metrics, day):
    return {(s["work_id"], s["metric"]): s for s in metrics["observations"] if s["day"] == day}


def main():
    folder = Path(mkdtemp(prefix="x-overview-history-", dir=ROOT/"state"))
    hashes = {
        f"{day}/{f}": sha256((source(SITE, day)/f).read_bytes()).hexdigest()
        for day in (DAY, NEXT) for f in FILES
    }
    number = port()
    with server(folder/"history.sqlite3", number):
        call = request(number)
        day27, day28 = (overview(call, day) for day in (DAY, NEXT))
        first, second = selected(day27, DAY), selected(day28, DAY)
        assert first == second
        raw27 = data(source(SITE, DAY)/FILES[0])["postAnalytics"]
        public27 = {p["url"]:p for p in data(source(SITE, DAY)/FILES[1])}
        assert len(raw27) == 4
        for original in raw27:
            original_id = original["url"].rsplit("/", 1)[1]
            public = public27[original["url"]]
            published = datetime.fromisoformat(public["published"])
            expected_age = int((datetime.fromisoformat(original["observed"])-published).total_seconds()/60)
            for metric, label in METRICS.items():
                sample = first[original_id, metric]
                assert sample["raw"] == original["metrics"][label] and sample["raw_label"] == label, sample
                assert sample["value"] == int(original["metrics"][label]) and sample["unit"] is None, sample
                assert sample["age_minutes"] == expected_age and sample["observed_at"] == original["observed"], sample
                assert sample["source"] == "archive_x_post_analytics" and sample["precision"] == "recorded", sample
            sampled_public = first[original_id, "x_post_views"]
            assert sampled_public["value"] == public["postViews"] and sampled_public["observed_at"] == public["observed"]
            assert sampled_public["source"] == "archive_x_post_views" and sampled_public["observed_at"] != original["observed"]
            work = next(w for w in day27["works"] if w["id"] == original_id)
            assert int(datetime.fromisoformat(work["published_at"]).timestamp()) == int(published.timestamp()), work
        assert len(first) == 16
        following = selected(day28, NEXT)
        assert {m:following[(TYPING,m)]["value"] for m in METRICS} == {
            "x_impressions":594,"x_video_views":249,"x_unique_views":178,
        }
        assert first[TYPING,"x_video_views"]["label"] == following[TYPING,"x_video_views"]["label"] == "视频浏览量"
        assert following[TYPING,"x_video_views"]["raw_label"] == "视频浏览量"
        assert following[TYPING,"x_post_views"]["value"] == 594, following

    # A corrupt row must not roll back siblings; a post without a matching
    # publication time keeps the valid readings but has no inferred age.
    incomplete = folder/"incomplete"
    dest = source(incomplete, DAY)
    dest.mkdir(parents=True)
    for name in FILES:
        shutil.copyfile(source(SITE, DAY)/name, dest/name)
    target = incomplete/"src/data/published-videos.ts"
    target.parent.mkdir(parents=True)
    shutil.copyfile(SITE/"src/data/published-videos.ts", target)
    posts = data(dest/FILES[1])
    next(p for p in posts if p["url"].endswith(MAGI)).pop("published")
    write(dest/FILES[1], posts)
    video = data(dest/FILES[0])
    next(p for p in video["postAnalytics"] if p["url"].endswith(GLM)).pop("observed")
    write(dest/FILES[0], video)
    number = port()
    with server(folder/"incomplete.sqlite3", number, incomplete):
        call = request(number)
        gap = selected(overview(call, DAY), DAY)
        assert not any(work == GLM for work, _ in gap)
        for metric in METRICS:
            assert gap[MAGI,metric]["age_minutes"] is None, gap[MAGI,metric]
            assert gap[TYPING,metric] == first[TYPING,metric]
    (dest/FILES[2]).unlink()  # Isolated fixture only.
    number = port()
    with server(folder/"no-scope.sqlite3", number, incomplete):
        unproven = selected(overview(request(number), DAY), DAY)
        assert (TYPING,"x_video_views") not in unproven
        assert unproven[TYPING,"x_impressions"] == first[TYPING,"x_impressions"]

    assert hashes == {
        f"{day}/{f}":sha256((source(SITE, day)/f).read_bytes()).hexdigest()
        for day in (DAY, NEXT) for f in FILES
    }
    target = folder/"verification.json"
    write(target, {"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),
        "scope":"Actual 7-day overview endpoint; archived samples, no new live reads",
        "original_sha256":hashes, "day27":list(first.values()),"day28":list(following.values()),
        "day27_identical_inside_day28_window":first==second, "missing_time_and_row":list(gap.values()),
        "unsigned_label_not_classified":(TYPING,"x_video_views") not in unproven})
    print(target)


if __name__ == "__main__":
    main()
