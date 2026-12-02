import sqlite3, json, datetime
con=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\backend-source\state\ops.sqlite3')
row=con.execute("SELECT id,task,state,intent_at,claimed_at,deadline,package FROM browser_extension_jobs WHERE id=14").fetchone()
print('job14:',row[0],row[1],row[2],'intent_at',row[3])
pkg=json.loads(row[6])
print('pkg keys:',sorted(pkg.keys()))
print('pkg body len:',len(pkg.get('body','')),'endswith repr:',repr(pkg.get('body','')[-40:]))
evrows=con.execute("SELECT kind,body FROM browser_extension_preparation_events WHERE job=14").fetchall()
for k,b in evrows:
    print('event kind:',k)
    if k=='attachment':
        ev=json.loads(b)
        print(' ev keys:',sorted(ev.keys()))
        print(' bound_files:',ev.get('bound_files'))
        print(' tiles:',ev.get('tiles'))
        print(' empty/upload_count/error:',ev.get('empty_before_upload'),ev.get('upload_count'),ev.get('upload_error'))
print('positions:',pkg.get('images'))
# replicate ordered_intent_ids
def ordered_intent_ids(positions, proof):
    if not (2<=len(positions)<=4) or proof.get('kind')!='ordered_original_upload' or proof.get('empty_before_upload')!=True or proof.get('upload_count')!=1 or proof.get('upload_error')!=False:
        return None
    files=proof.get('bound_files'); tiles=proof.get('tiles')
    if not files or not tiles or len(files)!=len(positions) or len(tiles)!=len(positions): return None
    ids=[]
    for i,(position,file_,tile) in enumerate(zip(positions,files,tiles)):
        order=i+1
        expected=position.get('id')
        medium=tile.get('media_id')
        if file_.get('position')!=order or file_.get('sha256')!=expected or tile.get('position')!=order \
           or tile.get('proof')!='continuity_media_id' or tile.get('chain')!='positional_node_continuity' \
           or tile.get('loaded')!=True or not (4<=len(str(medium))<=64) or medium in ids:
            return None
        ids.append(medium)
    return ids
att=con.execute("SELECT body FROM browser_extension_preparation_events WHERE job=14 AND kind='attachment' ORDER BY id DESC LIMIT 1").fetchone()
ids=ordered_intent_ids(pkg['images'],json.loads(att[0]))
print('ordered_intent_ids replication ->',ids)
con.close()
