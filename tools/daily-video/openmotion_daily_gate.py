"""Keep daily OpenMotion production on the reviewed packaging and narration clock."""

import argparse
import base64
import hashlib
import html
import json
import math
import re
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

import numpy as np
from bs4 import BeautifulSoup

from check_packaging_cues import conflicts
from daily_visual_check import visual_issues
from daily_storyboard import APPROVAL, approved as approved_board, board, board_hash, verify_mounts
from openmotion_packaging import fixed_opening_lines, read_packaging


MASTER = Path(__file__).resolve().parents[2] / "video/templates/daily-openmotion-v1/index.html"
WIPES = {"summary-to-body", "savings-to-news", "news-to-site"}
RATE = 48000
REVIEW = "openmotion-review.json"
MAX_CAPTION_DURATION = 9.0


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fingerprint(root):
    hashes = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        if path.is_file() and rel != REVIEW:
            hashes.update(rel.encode("utf-8") + b"\0" + digest(path).encode("ascii") + b"\n")
    return hashes.hexdigest()


def close(a, b, tolerance=0.000002):
    return abs(float(a) - float(b)) <= tolerance


def pcm(path, start=None, duration=None):
    args = [] if start is None else ["-ss", f"{start:.8f}"]
    stop = [] if duration is None else ["-t", f"{duration:.8f}"]
    data = subprocess.check_output([
        "ffmpeg", "-v", "error", *args, "-i", str(path), *stop,
        "-map", "0:a:0", "-ar", str(RATE), "-ac", "2", "-f", "s16le", "-",
    ])
    return np.frombuffer(data, dtype="<i2").reshape(-1, 2)


def wav(path):
    with wave.open(str(path)) as audio:
        require((audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) == (RATE, 2, 2),
                f"{path.name}: expected 48 kHz stereo PCM16")
        return np.frombuffer(audio.readframes(audio.getnframes()), dtype="<i2").reshape(-1, 2)


def probe_video(path):
    info = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries",
        "stream=codec_type,width,height,r_frame_rate,duration,nb_frames", "-of", "json", str(path)
    ]))
    streams = info["streams"]
    require([s["codec_type"] for s in streams] == ["video", "audio"], "Expected one video and one audio stream")
    return streams[0]


def millis(s):
    h, m, sec, ms = map(int, re.split("[:,]", s))
    return ((h * 60 + m) * 60 + sec) * 1000 + ms


def stamp(t):
    h, t = divmod(t, 3600000)
    m, t = divmod(t, 60000)
    s, ms = divmod(t, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def voice_onset(samples):
    width = RATE // 100
    chunks = samples[:len(samples) // width * width].astype(float).reshape(-1, width, 2)
    return np.flatnonzero(np.sqrt(np.mean(chunks**2, axis=(1, 2))) > 32768 * 10**(-40 / 20))


def timeline_check(project):
    """Verify the real editable mounts, captions and the audio handed to the encoder."""
    t = read(project / "timeline.json")
    issues = list(conflicts(t))
    require(not issues, "Caption overlaps packaging:\n" + "\n".join(issues))
    windows = t.get("packaging_windows") or {}
    html = BeautifulSoup((project / "index.html").read_text(encoding="utf-8"), "html.parser")
    locale = html.html.get("lang", "zh-CN")
    welcome_line, summary_line = fixed_opening_lines(locale)
    master = BeautifulSoup(MASTER.read_text(encoding="utf-8"), "html.parser")
    mounts = html.select("[data-composition-src]")
    rows = board(t)
    verify_mounts(project, rows, mounts)
    issues = visual_issues(project, t, mounts, locale, reviewed_rows=rows)
    require(not issues, "Daily visual gate:\n" + "\n".join(issues))
    ids = {"opening-animation", *(x["data-composition-id"] for x in mounts
           if x["data-composition-id"] in WIPES)}
    require(set(windows) == ids and set(t.get("insert_windows", {})) == ids - {"opening-animation"},
            "Missing or incomplete shared packaging clock; build the project with NarrationClock")
    fps, templates = read_packaging(MASTER, windows)
    require(RATE % fps == 0 and html.select_one("[data-fps]").get("data-fps") == str(fps), "Packaging FPS differs from master")
    per_frame = RATE // fps
    shots = t["shots"]
    caps = t["captions"]
    visual_caps = html.select(".today-caption")
    srt = re.split(r"\r?\n\r?\n", (project / "captions.srt").read_text(encoding="utf-8-sig").strip())
    require(len(visual_caps) == len(caps) == len(srt), "Caption track or SRT does not match the timeline")
    for cue, layer, block in zip(caps, visual_caps, srt):
        a, b = cue["start"], cue["end"]
        no, ts, text = block.split("\n", 2)
        require(int(no) == cue["n"] and [millis(x) for x in ts.split(" --> ")] == [round(a * 1000), round(b * 1000)]
                and text == layer.get_text() == cue["text"]
                and close(layer["data-start"], a) and close(layer["data-duration"], b - a),
                f"Caption {cue['n']}: timeline, HTML and SRT disagree")
        require(b - a <= MAX_CAPTION_DURATION + 1e-6,
                f"Caption {cue['n']} lasts {b - a:.2f}s (> {MAX_CAPTION_DURATION:.1f}s); "
                "split long captions instead of truncating")
    narration = html.select_one("audio#narration")
    require(narration and close(narration["data-start"], 0) and narration["src"] == "assets/current/narration.wav",
            "Expected the single shared narration track")
    voice = wav(project / narration["src"])
    mixed = wav(project / "assets/current/mix.wav")
    require(abs(len(voice) / RATE - float(narration["data-duration"])) < 0.00001
            and abs(len(mixed) / RATE - t["duration"]) <= 1 / RATE, "Wrong narration or mix duration")
    result = {}
    previous = 0
    for name, w in sorted(windows.items(), key=lambda pair: pair[1]["start_frame"]):
        start, end = w["start_frame"], w["clear_frame"]
        a, b = start * per_frame, end * per_frame
        fail = lambda msg: f"{name} at {start / fps:.3f}s: {msg}"
        require(type(start) is int and type(end) is int and start >= previous and end <= len(voice) // per_frame
                and (name != "opening-animation" or start == 0)
                and end - start == templates[name].frames
                and close(w["start"], start / fps) and close(w["end"], end / fps), fail("invalid or shortened master window"))
        previous = end
        [mount] = [x for x in mounts if x["data-composition-id"] == name]
        [shot] = [x for x in shots if x["shot"] == name]
        require(close(mount["data-start"], start / fps) and close(mount["data-duration"], (end - start) / fps)
                and close(shot["start"], start / fps) and close(shot["end"], end / fps), fail("actual mount, shot and clock disagree"))
        next_caption = next((x for x in caps if x["start"] >= end / fps - 0.000001), None)
        hidden = templates[name].hidden_cut_frame
        picture_start = (start + hidden) / fps if hidden is not None else end / fps
        next_picture = [x for x in shots if x["shot"] not in ids and close(x["start"], picture_start) and x["end"] > end / fps]
        joined = name == "opening-animation" and len(caps) > 1 and close(caps[1]["start"], 1.85) and close(caps[1]["end"], 3.29)
        if joined:
            next_caption = caps[1]
            take = pcm(Path("G:/Yangmao-Media/video/fixed-opening-105/joined.wav"))[3360:]
            require(np.array_equal(voice[b:len(take)], take[b:]), fail("fixed introduction audio mismatch"))
        require(next_caption and (joined or close(next_caption["start"], end / fps)) and next_picture
                and any(x["data-composition-id"] in {s["shot"] for s in next_picture}
                        and close(x["data-start"], picture_start) for x in mounts), fail("next picture or caption misses the covered cut or clear frame"))
        if name == "summary-to-body":
            outgoing = [m for m in mounts if m["data-composition-id"] in {"summary-stage", "summary-chrome"}]
            require(outgoing and all(float(m["data-start"]) + float(m["data-duration"]) <= picture_start + .000002
                                     for m in outgoing), fail("outgoing summary is still mounted after the covered cut"))
        require(not voice[a:b].any(), fail("summary and body narration must stay outside packaging"))
        onset = voice_onset(voice[b:b + RATE // 10])
        require(len(onset) > 0, fail("no active narration in the first 100 ms after the clear frame"))
        origin = float(master.find(id="mount-" + name)["data-start"])
        expected = np.zeros((b - a, 2), dtype=float)
        referenced = set()
        for sound in master.select("audio"):
            rel = float(sound["data-start"]) - origin
            if not 0 <= rel < float(templates[name].authored_seconds):
                continue
            track = html.find("audio", id=sound["id"])
            require(track and track["src"] == sound["src"] and close(track["data-start"], start / fps + rel)
                    and all(close(track[k], sound[k]) for k in ("data-duration", "data-volume", "data-fade-out")),
                    fail(f"missing or shifted approved sound {sound['id']}"))
            sample = round((start / fps + rel) * RATE) - a
            asset = project / track["src"]
            require(digest(asset) == digest(MASTER.parent / sound["src"]), fail(f"approved sound asset changed: {track['id']}"))
            data = pcm(asset)[:round(float(sound["data-duration"]) * RATE)].astype(float)
            data *= float(sound["data-volume"])
            fade = round(float(sound["data-fade-out"]) * RATE)
            if fade:
                data[-fade:] *= np.linspace(1, 0, fade)[:, None]
            require(sample >= 0 and sample + len(data) <= len(expected), fail("packaging sound spills past cut"))
            expected[sample:sample + len(data)] += data
            referenced.add(track["id"])
        if name == "opening-animation":
            require(caps[0]["text"] == welcome_line and close(caps[0]["start"], 0)
                    and caps[0]["end"] <= end / fps + .000001, fail("missing fixed welcome at frame zero"))
            require(sum(cue["text"] == welcome_line for cue in caps) == 1, fail("do not repeat the fixed welcome"))
            require(next_caption["text"] == summary_line and any(s["shot"] == "summary-stage" for s in next_picture)
                    and any(m["data-composition-id"] == "summary-stage" and close(m["data-start"], end / fps) for m in mounts),
                    fail("the summary and its fixed line must start on the clear frame"))
            require(sum(cue["text"] == summary_line for cue in caps) == 1,
                    fail("do not repeat the fixed summary line"))
            welcome = html.select("audio#opening-welcome")
            require(len(welcome) == 1, fail("expected a separate fixed welcome track"))
            track = welcome[0]
            require(track["src"] == "assets/current/opening-welcome.wav"
                    and close(track["data-start"], 0) and close(track.get("data-volume", 1), 1)
                    and close(track.get("data-fade-out", 0), 0), fail("welcome track must start with the opener"))
            speech = wav(project / track["src"])
            require(len(speech) == b - a and close(track["data-duration"], len(speech) / RATE),
                    fail("welcome track must fit wholly inside the opener"))
            welcome_onset = voice_onset(speech[:per_frame])
            require(len(welcome_onset) > 0, fail("welcome voice is missing from the first frame"))
            if joined:
                require(np.array_equal(speech, take[:b]), fail("fixed welcome audio mismatch"))
            expected += speech
            referenced.add(track["id"])
            require(np.max(np.abs(expected)) <= 32767, fail("welcome and packaging sounds clip when mixed"))
        other_tracks = {x["id"] for x in html.select("audio:not(#narration)")
                        if float(x["data-start"]) < end / fps
                        and float(x["data-start"]) + float(x["data-duration"]) > start / fps}
        require(referenced and other_tracks == referenced and
                np.array_equal(mixed[a:b], np.rint(np.clip(expected, -32768, 32767)).astype("<i2")),
                fail("the encoder mix differs from the approved packaging sounds and fixed welcome"))
        result[name] = {"start_frame": start, "clear_frame": end, "active_voice_seconds": end / fps + int(onset[0]) / 100}
    return result


def reviewed(project):
    approved_board(project, board(read(project / "timeline.json")))
    timeline_check(project)
    require((project / REVIEW).is_file(), "Coordinator approval for this exact phone preview is missing")
    record = read(project / REVIEW)
    require(record["project_sha256"] == fingerprint(project), "Reviewed project changed; re-review the affected cuts")
    require(record.get("approval_reference"), "Coordinator approval reference is missing")
    preview = Path(record["preview"])
    require(preview.is_file() and digest(preview) == record["preview_sha256"],
            "Approved preview changed or is missing")
    return record


def encoded_check(project, video, offset=0):
    """Compare the actual MP4 audio at every transition to the reviewed encoder mix."""
    t = read(project / "timeline.json")
    for name, w in t["packaging_windows"].items():
        start, end = w["start"], w["end"]
        length = end - start + .35
        expected = pcm(project / "assets/current/mix.wav", start, length)
        actual = pcm(video, start + offset, length)
        n = min(len(expected), len(actual))
        require(abs(len(expected) - len(actual)) < 96, f"{name}: encoded audio span missing")
        boundary = round((end - start) * RATE)
        a, b = expected[:boundary].astype(float), actual[:boundary].astype(float)
        # AAC changes the waveform of paper transients. Check synchronized energy and
        # reject new sound outside the known cues, where the mix is deliberately quiet.
        width = RATE // 100
        whole = len(a) // width * width
        levels = lambda samples: np.sqrt(np.mean(samples[:whole].reshape(-1, width, 2)**2, axis=(1, 2)))
        left, right = levels(a), levels(b)
        require(np.all(right[left < 16] <= 65) and
                np.linalg.norm(left - right) <= .15 * np.linalg.norm(left) and
                np.corrcoef(a.ravel(), b.ravel())[0, 1] >= .95,
                f"{name}: encoded packaging differs from the approved sounds")
        a, b = expected[boundary:n].astype(float), actual[boundary:n].astype(float)
        error = np.sqrt(np.mean((a - b)**2))
        require(error <= max(100, .12 * np.sqrt(np.mean(a**2))), f"{name}: encoded voice differs after the clear frame")


def run_video(project, renderer, output, workers, expected_sha, *, phone):
    require(output.suffix.lower() == ".mp4" and not output.exists(), "Choose a new local MP4 output path")
    require(not output.is_relative_to(project), "Keep rendered files outside the reviewed project")
    require(renderer.is_file() and workers > 0, "Provide the existing pinned OpenMotion renderer and a positive worker count")
    clock = read(project / "timeline.json")
    parts = output.with_name(output.stem + "-frames")
    candidate = output.with_name(output.stem + "-checking.mp4")
    require(not parts.exists() and not candidate.exists(), "Choose a new output path; existing intermediates are preserved")
    output.parent.mkdir(parents=True, exist_ok=True)
    fps = 15 if phone else 30
    frames = math.ceil(clock["duration"] * fps - .00001)
    subprocess.run(["node", str(renderer), str(project), str(parts), "0", str(frames),
                    str(workers), "phone" if phone else "full"], check=True)
    subprocess.run([
        "ffmpeg", "-n", "-v", "error", "-f", "concat", "-safe", "0", "-i", str(parts / "parts.ffconcat"),
        "-i", str(project / "assets/current/mix.wav"), "-map", "0:v", "-map", "1:a",
        "-c:v", "copy", "-c:a", "aac", "-b:a", "144k" if phone else "192k", "-movflags", "+faststart",
        str(candidate),
    ], check=True)
    result = probe_video(candidate)
    require(int(result["nb_frames"]) == frames and result["r_frame_rate"] == f"{fps}/1"
            and (result["width"], result["height"]) == ((390, 220) if phone else (1920, 1080)),
            "Unexpected encoded frame count, dimensions or frame rate")
    subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-i", str(candidate), "-f", "null", "-"], check=True)
    encoded_check(project, candidate)
    require(expected_sha == fingerprint(project), "Project changed during rendering; output is not approved")
    candidate.rename(output)


def receipt_path(video):
    return video.with_suffix(".openmotion.json")


def phone_review_sheet(video, rows, fps):
    """Pair aligned words and editorial intent with frames from the encoded preview."""
    samples = []
    for row in rows:
        start, end = row["start"], row["end"]
        times = [(start + end) / 2]
        # Phone review sampling density: one extra frame roughly every 3 seconds
        # inside long shots so the reviewer sees progression, not a gate decision.
        if end - start > 3.0:
            count = math.ceil((end - start) / 3.0)
            times = [start + (i + .5) * (end - start) / count for i in range(count)]
        for when in times:
            first = math.ceil(start * fps - 1e-5)
            last = math.ceil(end * fps - 1e-5) - 1
            require(first <= last, f"{row['shot']}: no frame inside shot")
            frame = max(first, min(last, round(when * fps)))
            samples.append((frame, row))
    frame_numbers = sorted({frame for frame, _ in samples})
    terms = [f"eq(n\\,{frame})" for frame in frame_numbers]
    while len(terms) > 1:
        terms = [f"({left}+{right})" for left, right in zip(terms[::2], terms[1::2])] + (
            terms[-1:] if len(terms) % 2 else []
        )
    selected = terms[0]
    esc = html.escape
    with tempfile.TemporaryDirectory(prefix="daily-phone-review-") as temp:
        subprocess.run([
            "ffmpeg", "-v", "error", "-xerror", "-i", str(video), "-vf", f"select={selected}",
            "-fps_mode", "vfr", "-start_number", "0", str(Path(temp) / "%05d.png"),
        ], check=True)
        frames = sorted(Path(temp).glob("*.png"))
        require(len(frames) == len(frame_numbers), "Phone review sheet is missing encoded frames")
        images = {n: base64.b64encode(p.read_bytes()).decode("ascii") for n, p in zip(frame_numbers, frames)}
    target = video.with_suffix(".review.html")
    with target.open("x", encoding="utf-8") as out:
        out.write('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
                  '<title>日报手机预览对照</title><style>body{font:16px system-ui;margin:1rem}'
                  'main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,25rem),1fr));gap:1rem}'
                  'article{border:1px solid #bbb;padding:.75rem}img{max-width:100%;height:auto}</style>'
                  '<h1>日报手机预览对照</h1><p>核对每镜口播与实际画面，长镜请在 MP4 中核对动作发生的时间。</p><main>')
        for frame, row in samples:
            minutes, seconds = divmod(frame / fps, 60)
            stamp = f"{int(minutes):02d}:{seconds:05.2f}"
            out.write(f"<article><h2>{stamp} · {esc(row['shot'])}</h2>"
                      f"<img loading='lazy' alt='手机预览实际帧' src='data:image/png;base64,{images[frame]}'>"
                      f"<p>口播：{esc(row['spoken'])}</p><p>应看到：{esc(row['visual_evidence'])}</p></article>")
        out.write("</main>")
    return target


def run_x(project, standard, cover, output):
    official = reviewed(project)
    record = read(receipt_path(standard))
    require(record == {"project_sha256": official["project_sha256"], "video_sha256": digest(standard)},
            "The standard MP4 was not exported from this approved project")
    require(output.suffix.lower() == ".mp4" and not output.is_relative_to(project), "Choose a new X MP4 outside the project")
    caption = output.with_suffix(".srt")
    candidate = output.with_name(output.stem + "-checking.mp4")
    require(not any(p.exists() for p in (output, caption, candidate)), "X output already exists; choose a new path")
    output.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([
        "ffmpeg", "-n", "-v", "error", "-loop", "1", "-framerate", "30", "-i", str(cover), "-i", str(standard),
        "-filter_complex", "[0:v]scale=1920:1080,format=yuv420p,trim=end_frame=21,setpts=PTS-STARTPTS[c];"
        "[1:v]setpts=PTS-STARTPTS[b];[c][b]concat=n=2:v=1:a=0[v];[1:a]adelay=700:all=1[a]",
        "-map", "[v]", "-map", "[a]", "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "16",
        "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(candidate),
    ], check=True)
    result = probe_video(candidate)
    require(int(result["nb_frames"]) == int(probe_video(standard)["nb_frames"]) + 21, "X must add exactly 21 frames")
    lead = pcm(candidate, 0, .7)
    require(len(lead) == round(.7 * RATE) and np.max(np.abs(lead.astype(np.int32))) <= 32, "X cover must be silent")

    def image(file, when):
        return np.frombuffer(subprocess.check_output([
            "ffmpeg", "-v", "error", "-ss", str(when), "-i", str(file), "-frames:v", "1",
            "-vf", "scale=390:220,format=gray", "-f", "rawvideo", "-"
        ]), dtype="u1").astype(float)

    require(np.mean(np.abs(image(standard, 0) - image(candidate, .7))) < 3, "X frame 21 does not match the standard opening")
    require(np.mean(np.abs(image(cover, 0) - image(candidate, .3))) < 6, "X cover does not match the supplied image")
    subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-i", str(candidate), "-f", "null", "-"], check=True)
    encoded_check(project, candidate, .7)
    subtitle = (project / "captions.srt").read_text(encoding="utf-8-sig")
    timecode = r"\d\d:\d\d:\d\d,\d\d\d"
    shifted = re.sub(fr"^({timecode}) --> ({timecode})$",
                     lambda m: f"{stamp(millis(m[1]) + 700)} --> {stamp(millis(m[2]) + 700)}",
                     subtitle, flags=re.M)
    require(official["project_sha256"] == fingerprint(project), "Project changed during X export")
    caption.write_text(shifted, encoding="utf-8")
    candidate.rename(output)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("stage", choices=["storyboard", "approve-storyboard", "check", "build", "preview", "approve", "export", "x", "encoded"])
    p.add_argument("project", type=Path)
    p.add_argument("--approval-reference")
    p.add_argument("--builder", type=Path)
    p.add_argument("--locale", choices=["zh-CN", "zh-Hant"])
    p.add_argument("--preview", type=Path)
    p.add_argument("--renderer", type=Path)
    p.add_argument("--workers", type=int, default=5)
    p.add_argument("--video", type=Path)
    p.add_argument("--standard", type=Path)
    p.add_argument("--cover", type=Path)
    p.add_argument("--offset", type=float, choices=[0, .7], default=0)
    args = p.parse_args()
    project = args.project.resolve()
    if args.stage in {"storyboard", "approve-storyboard"}:
        rows = board(read(project / "timeline.json"))
        report = project / "storyboard.json"
        if args.stage == "storyboard":
            report.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
            print(report)
        else:
            require(report.is_file() and read(report) == rows, "先生成并审阅当前 storyboard.json")
            require(args.approval_reference and args.approval_reference.strip(), "缺少分镜实际放行记录")
            (project / APPROVAL).write_text(json.dumps({"sha256": board_hash(rows),
                "approval_reference": args.approval_reference}, ensure_ascii=False), encoding="utf-8")
    elif args.stage == "export":
        record = reviewed(project)
        if args.video:
            require(args.renderer, "--renderer is needed to create an MP4")
            output = args.video.resolve()
            require(not receipt_path(output).exists(), "Standard export receipt already exists")
            run_video(project, args.renderer.resolve(), output, args.workers, record["project_sha256"], phone=False)
            sig = {"project_sha256": record["project_sha256"], "video_sha256": digest(output)}
            receipt_path(output).write_text(json.dumps(sig, indent=2) + "\n", encoding="utf-8")
            print(args.video)
        else:
            print(json.dumps(record, ensure_ascii=False))
    elif args.stage == "encoded":
        require(args.video, "Supply the actual MP4 with --video")
        reviewed(project)
        encoded_check(project, args.video, args.offset)
    elif args.stage == "x":
        require(args.video and args.standard and args.cover, "Supply --video, --standard and --cover")
        run_x(project, args.standard, args.cover, args.video.resolve())
    else:
        if args.stage == "build":
            require(args.builder and args.locale, "Supply --builder and --locale")
            builder = args.builder.resolve()
            subprocess.run([sys.executable, "-X", "utf8", str(builder), args.locale], check=True, cwd=builder.parent)
        if args.stage in {"preview", "approve"}:
            approved_board(project, board(read(project / "timeline.json")))
        windows = timeline_check(project)
        sha = fingerprint(project)
        if args.stage == "preview":
            require(args.video and args.renderer, "Supply --video and --renderer for a phone preview")
            preview = args.video.resolve()
            require(not receipt_path(preview).exists(), "Preview receipt already exists; choose a new path")
            clock = read(project / "timeline.json")
            rows = board(clock)
            editorial = bool(rows) and all(row["template"] == "editorial-body" for row in rows)
            require(not editorial or not preview.with_suffix(".review.html").exists(),
                    "Phone review sheet already exists; choose a new path")
            run_video(project, args.renderer.resolve(), preview, args.workers, sha, phone=True)
            if editorial:
                print(phone_review_sheet(preview, rows, int(probe_video(preview)["r_frame_rate"].split("/")[0])))
            record = {"project_sha256": sha, "preview_sha256": digest(preview)}
            receipt_path(preview).write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
            print(preview)
            return
        if args.stage == "approve":
            require(args.preview and args.approval_reference and args.approval_reference.strip(),
                    "Supply the actual approved phone preview and coordinator approval reference")
            preview = args.preview.resolve()
            rendered = read(receipt_path(preview))
            require(rendered == {"project_sha256": sha, "preview_sha256": digest(preview)},
                    "This preview does not match the current project")
            record = {**rendered, "preview": str(preview), "approval_reference": args.approval_reference}
            (project / REVIEW).write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        else:
            print(json.dumps({"project_sha256": sha, "windows": windows}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(f"OpenMotion gate: {error}")
