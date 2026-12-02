"""Read the eight registered writer sources as bytes through the local workbench."""
from hashlib import sha256
from http.client import HTTPConnection
from pathlib import Path
from tempfile import mkdtemp
from urllib.parse import quote
import json
import sqlite3

from operations import ROOT, port, request
from role_versions import BIN, local_server


def main():
    reference=json.loads((ROOT/"state/coo-ui-handoff-20261129/writer-asset-links.json").read_text(encoding="utf-8"))
    day=reference["day"]
    folder=Path(mkdtemp(prefix="writer-assets-check-",dir=ROOT/"state"))
    db=folder/"verification.sqlite3"
    with sqlite3.connect((ROOT/"state/ops.sqlite3").as_uri()+"?mode=ro",uri=True) as original,sqlite3.connect(db) as copy:
        original.backup(copy)
    number=port()
    call=request(number)
    api=f"/api/days/{day}"
    def fetch(path, status=200, **headers):
        with_http=HTTPConnection("127.0.0.1",number,timeout=8)
        try:
            with_http.request("GET",path,headers=headers)
            reply=with_http.getresponse()
            data=reply.read()
            assert reply.status==status,(path,reply.status,data[:300])
            return dict(reply.getheaders()),data
        finally:
            with_http.close()
    with local_server(db,number):
        known={}
        checks=[]
        for expected in reference["items"]:
            item=expected["item"]
            if item not in known:
                known[item]=call("GET",f"{api}/topics/{item}")["source"]
            entry=next(link for link in known[item]["asset_links"] if link["label"]==expected["label"])
            headers,received=fetch(entry["href"])
            src=Path(expected["file"])
            assert received==src.read_bytes() and entry["bytes"]==len(received)
            assert headers["content-type"]==entry["content_type"]
            assert headers["x-content-type-options"]=="nosniff"
            if src.suffix==".html":
                assert headers["content-type"]=="text/plain; charset=utf-8" and "sandbox" in headers["content-security-policy"]
            ranges=False
            if src.suffix==".mp4":
                selected,first=fetch(entry["href"],206,Range="bytes=0-255")
                assert first==received[:256] and selected["accept-ranges"]=="bytes"
                assert selected["content-range"]==f"bytes 0-255/{len(received)}"
                _,last=fetch(entry["href"],206,Range="bytes=-8")
                assert last==received[-8:]
                fetch(entry["href"],416,Range=f"bytes={len(received)}-")
                ranges=True
            if str(src).startswith("G:"):
                tail=src.relative_to(Path("G:/Yangmao-Media/workspace"))
                assert (ROOT.parent/"yangmao-web"/tail).samefile(src)
            checks.append({**entry,"item":item,"original":str(src),"sha256":sha256(received).hexdigest(),"range_verified":ranges})
        uid=checks[-1]["href"].rsplit("/",1)[-1]
        fetch(f"{api}/writer-assets/P-20261129-01/{uid}",404)
        fetch(f"{api}/writer-assets/C-20261129-01/"+quote(checks[-1]["original"],safe=""),404)
        fetch(checks[-1]["href"],403,Origin="https://not-local.invalid")
    assert len(checks)==len(reference["items"])==8
    proof={"binary_sha256":sha256(BIN.read_bytes()).hexdigest(),"day":day,"files":checks,
        "wrong_item_rejected":True,"raw_path_rejected":True,"external_origin_rejected":True}
    (folder/"verification.json").write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding="utf-8")
    print(folder/"verification.json")


if __name__=="__main__":
    main()
