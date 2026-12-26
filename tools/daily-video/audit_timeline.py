import sys, json, statistics

def audit(project_dir):
    """Independent read-only re-check of an assembled timeline. No trust in producer claims."""
    tl = json.load(open(project_dir + "/timeline.json", encoding="utf-8"))
    shots = [s for s in tl["shots"] if s["template"].startswith("miejiang-ppt")]
    durs = [s["end"] - s["start"] for s in shots]
    over = [(s["shot"], round(s["end"]-s["start"], 2)) for s in shots if s["end"]-s["start"] > 5.0]
    stats = {
        "ppt_shots": len(shots),
        "avg": round(statistics.mean(durs), 2) if durs else 0,
        "median": round(statistics.median(durs), 2) if durs else 0,
        "max": round(max(durs), 2) if durs else 0,
        "min": round(min(durs), 2) if durs else 0,
        "over_5s": over,
        "pass": len(over) == 0 and (not durs or statistics.mean(durs) <= 4.0),
    }
    return stats

if __name__ == "__main__":
    stats = audit(sys.argv[1])
    print(json.dumps(stats, ensure_ascii=False, indent=1))
    sys.exit(0 if stats["pass"] else 1)