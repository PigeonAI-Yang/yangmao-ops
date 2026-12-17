import base64
import json
import sys
import tempfile
from pathlib import Path

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, utils

def seal(key, document):
    payload = flow.wire(document)
    r, s = utils.decode_dss_signature(key.sign(payload, ec.ECDSA(hashes.SHA256())))
    return {"payload_base64": base64.b64encode(payload).decode("ascii"),
            "signature_base64": base64.b64encode(r.to_bytes(32, "big") + s.to_bytes(32, "big")).decode("ascii")}

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "desktop-packaging"))
import release_flow as flow
import release_build
import rollback_rehearsal


BACKUP = Path(r"J:\PigeonYang\yangmao-workbench-delete-backup-20261216")
FIXTURES = BACKUP / "evidence" / "migration-fixtures"
ASSETS = BACKUP / "github" / "assets" / "v0.1.5"
SOURCE = {
    "version": "0.1.5",
    "repo": "PigeonAI-Yang/yangmao-workbench",
    "tag": "v0.1.5",
    "manifest_sha256": "80a4e07232be69e6aa620d333b30a839ad8ec788ce1ca8aabc4185a5d4649f52",
    "setup_sha256": "fe3866f002c439ac824824c28185653d028ddbe17d1fc5f55e54f1f7b70f1bf3",
    "setup_size": 70883936,
    "manifest_file": str(FIXTURES / "signed-latest.json"),
    "setup_file": str(ASSETS / "YangmaoWorkbench-Setup-x64.exe"),
}
PUBLIC = "N9S/fLXrdXtKzmxO8kj4fyRp2dmB7G5f0xkQE3XegGe6tjNWso4kIq52F6NkYo52PC5yzVZCaN1/YCfulKj9SA=="
CONTROL = "5mnV1z0O7aw8e5rv6DiCOZw2Z/DIQdzJkiCrmVNm+S47DfcQKVphP3eRdQzuKvMM+aHndxPvQ0Lyn8FGnzIudA=="
BUILDER = "BManIkjugJhcYmlG2SnKiz88vAd9QvKq8Si/xVdV2xjOXiUzA33D0v2gWYDD5bJEEnVoA+0wq4d5PjlzMBDwUw=="

class Forge:
    def merge(self, *a, **k): return None
    def main(self): return "6489b0fd38326de4e9e04f70ce34e51003b4319c"
    def pull(self, pr): return {"base":"main","head":"0cad29a1b1373343d20f295933f05f22807afd3a","merged":"6489b0fd38326de4e9e04f70ce34e51003b4319c"}
    def first_parents(self, head, baseline): return ["6489b0fd38326de4e9e04f70ce34e51003b4319c"]
    def contains(self, sha): return True

class Origin:
    def __init__(self, index=None): self.index_value=index
    def index(self): return self.index_value, None
    def url(self, name): return "https://github.com/PigeonAI-Yang/yangmao-ops/releases/latest/download/" + name
    def read(self, *a, **k): return None

def batch():
    return {"schema":"workbench.release-intent.v1","repo":"PigeonAI-Yang/yangmao-ops","batch":"WB-20261217-1",
      "expires_at":"2099-01-01T00:00:00Z","snapshot":"6489b0fd38326de4e9e04f70ce34e51003b4319c",
      "snapshot_acceptance_ref":"signed_task fixture","requests":[{
        "id":"OWNER-workbench-private-migration","source":"owner","pr":20,
        "accepted_head":"0cad29a1b1373343d20f295933f05f22807afd3a","accepted":True,
        "acceptance_ref":"fixture acceptance","kind":"feature","note":"桌面发行能力迁入私有主仓并变更升级渠道",
        "request_ref":"站长授权","authorization":{a:"fixture" for a in
        ("merge","package","publish","github_release","push_release_docs","merge_release_docs")}}]}

base_cfg={"initial_base":"d211b9f58361d4331c049151a163781ec1840e7b","initial_version":"0.3.0",
  "update_public_key":PUBLIC,"control_public_key":CONTROL,"builder_public_key":BUILDER}

def prepare(cfg):
    return flow.prepare(batch(), cfg, Forge(), Origin(), flow.public(PUBLIC))[0]

# 1) migration release: offline source is bound and verified without network
migration=prepare({**base_cfg,"migration_rollback_base":{"0.3.0":SOURCE}})
assert migration["version"]=="0.3.0" and migration["rollback_from"]==["0.1.5"]
assert migration["rollback_source"]==SOURCE
key=flow.public(PUBLIC)
doc,raw=rollback_rehearsal.verified_manifest(None,key,"v0.1.5",SOURCE)
assert flow.sha(raw)==SOURCE["manifest_sha256"]
assert doc["sha256"]==SOURCE["setup_sha256"] and doc["size"]==SOURCE["setup_size"]
assert Path(SOURCE["setup_file"]).stat().st_size==SOURCE["setup_size"]

# 2) no bound source: first release has no rollback source and must not KeyError
plain=prepare(base_cfg)
assert plain["rollback_from"]==[] and plain.get("rollback_source") is None

from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric import utils

historic_key = ec.generate_private_key(ec.SECP256R1())
historic_numbers = historic_key.public_key().public_numbers()
historic_public = base64.b64encode(historic_numbers.x.to_bytes(32, "big") + historic_numbers.y.to_bytes(32, "big")).decode("ascii")
historic_asset = "versions/0.3.0/YangmaoWorkbench-Setup-x64.exe"
historic_manifest = {"schema_version": 1, "platform": "windows-x64", "version": "0.3.0",
    "setup_url": "https://github.com/PigeonAI-Yang/yangmao-ops/releases/download/v0.3.0/" + historic_asset,
    "notes": "fixture notes", "sha256": "0" * 64, "size": 1}
historic_index = seal(historic_key, historic_manifest)
historic_record = seal(historic_key, {
    "schema": "workbench.release-record.v1", "version": "0.3.0", "previous": None,
    "snapshot": "6489b0fd38326de4e9e04f70ce34e51003b4319c", "requests": [], "batch": "fixture",
    "intent_sha256": "0" * 64, "notes": historic_manifest["notes"], "asset": historic_asset,
    "sha256": historic_manifest["sha256"], "size": historic_manifest["size"],
    "manifest": historic_index})

class HistoricOrigin(Origin):
    def index(self):
        return flow.wire(historic_index), "fixture-token"
    def url(self, name):
        return "https://github.com/PigeonAI-Yang/yangmao-ops/releases/download/v0.3.0/" + name
    def read(self, name, limit=None):
        if name == "versions/0.3.0/release.json":
            return flow.wire(historic_record)
        return None

historic_batch = batch()
historic_batch["requests"][0]["kind"] = "fix"
historic_cfg = {**base_cfg, "initial_version": "0.3.1", "update_public_key": historic_public}
historic = flow.prepare(historic_batch, historic_cfg, Forge(), HistoricOrigin(), historic_key.public_key())[0]
assert historic["version"] == "0.3.1" and historic["rollback_from"] == ["0.3.0"]
assert historic.get("rollback_source") is None

# 3) a configured migration source for an unrelated version must not be fabricated
try:
    prepare({**base_cfg,"migration_rollback_base":{"9.9.9":SOURCE}})
except flow.Blocked:
    pass
else:
    raise AssertionError("unbound migration source must be refused")
# 4) wrong source signature/repo is refused
bad=dict(SOURCE); bad["manifest_file"]=str(FIXTURES / "bad-signature.json")
class Args: rollback_source=None
with tempfile.TemporaryDirectory() as tmp:
    p=Path(tmp)/"bad.json"; p.write_text(json.dumps(bad),encoding="utf-8")
    a=type("A",(),{"rollback_source":p})()
    assert rollback_rehearsal.rollback_source(a,"0.1.5")==bad
    try:
        rollback_rehearsal.verified_manifest(None,key,"v0.1.5",bad)
    except (flow.Blocked, ValueError):
        pass
    else:
        raise AssertionError("bad signature must be refused")
    wrong=dict(SOURCE,repo="PigeonAI-Yang/yangmao-ops"); p.write_text(json.dumps(wrong),encoding="utf-8")
    try:
        rollback_rehearsal.rollback_source(a,"0.1.5")
    except flow.Blocked:
        pass
    else:
        raise AssertionError("wrong migration repo must be refused")

print("offline migration rollback checks passed")