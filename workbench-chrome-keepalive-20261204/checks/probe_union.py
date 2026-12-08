import sqlite3
c=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\state\scratch-verify.sqlite3')
sql="""SELECT EXISTS(SELECT 1 FROM short_schedule_authorizations WHERE day=?1 AND fact=?2 AND rev<>?3
UNION SELECT 1 FROM manual_x_handoffs WHERE day=?1 AND fact=?2 AND channel='x' AND (planned_at IS NOT NULL OR post_id IS NOT NULL)
UNION SELECT 1 FROM x_local_dispatch WHERE day=?1 AND fact=?2 AND channel='x' AND (state='queued' OR intent IS NOT NULL)
UNION SELECT 1 FROM browser_extension_jobs WHERE day=?1 AND json_extract(package,'$.fact')=?2 AND purpose='publish' AND intent_at IS NOT NULL)"""
for day,fact,rev in [('2026-11-29','C-20261129-1014',1),('2026-11-29','C-20261129-1015',1),('2026-11-28','P-20261128-02',2),('2026-11-30','NONEXISTENT',1)]:
    print(day,fact,'rev',rev,'active=',c.execute(sql,(day,fact,rev)).fetchone()[0])
