import sqlite3, json, re
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
for jid in (6,8,9):
    row = db.execute("SELECT package FROM browser_extension_jobs WHERE id=?", (jid,)).fetchone()
    pkg = json.loads(row[0])
    body = pkg["body"]
    print("="*15, "job", jid, "len", len(body))
    # same regex as extension approvedLinks
    pat = re.compile(r"https?://[^\s<>\"'\u201c\u201d\u2018\u2019\uff0c\u3002\uff1b\uff01\uff1f\u3001\uff09]+|(?<![\w@./-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}(?::\d+)?(?:/[^\s<>\"'\u201c\u201d\u2018\u2019\uff0c\u3002\uff1b\uff01\uff1f\u3001\uff09]*)?(?![\w-])", re.I)
    for m in pat.finditer(body):
        end = m.end()
        trailing = body[end:].strip() == ""
        print(f"  link: {m.group()!r} pos {m.start()}-{end} trailing={trailing} schemed={bool(re.match(r'https?://', m.group()))}")
    print("  body tail:", repr(body[-90:]))
    print("  full body:", repr(body[:120]), "...")
