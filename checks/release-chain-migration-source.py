import json
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "desktop-packaging"))
import release_flow as flow
import release_build
import rollback_rehearsal

SOURCE = {
    "version": "0.1.5",
    "repo": "PigeonAI-Yang/yangmao-workbench",
    "tag": "v0.1.5",
    "manifest_sha256": "80a4e07232be69e6aa620d333b30a839ad8ec788ce1ca8aabc4185a5d4649f52",
    "setup_sha256": "fe3866f002c439ac824824c28185653d028ddbe17d1fc5f55e54f1f7b70f1bf3",
    "setup_size": 70883936,
}

class Forge:
    def merge(self, *a, **k):
        return None
    def main(self):
        return "6489b0fd38326de4e9e04f70ce34e51003b4319c"
    def pull(self, pr):
        return {"base": "main", "head": "0cad29a1b1373343d20f295933f05f22807afd3a",
                "merged": "6489b0fd38326de4e9e04f70ce34e51003b4319c"}
    def first_parents(self, head, baseline):
        return ["6489b0fd38326de4e9e04f70ce34e51003b4319c"]
    def contains(self, sha):
        return True
    def close_pr(self, *a, **k):
        return None

class Origin:
    url_calls = []
    def url(self, name):
        self.url_calls.append(name)
        return "https://github.com/PigeonAI-Yang/yangmao-ops/releases/latest/download/" + name
    def index(self):
        return None, None
    def read(self, *a, **k):
        return None

def batch():
    return {
        "schema": "workbench.release-intent.v1",
        "repo": "PigeonAI-Yang/yangmao-ops",
        "batch": "WB-20261217-1",
        "expires_at": "2099-01-01T00:00:00Z",
        "snapshot": "6489b0fd38326de4e9e04f70ce34e51003b4319c",
        "snapshot_acceptance_ref": "signed_task fixture",
        "requests": [{
            "id": "OWNER-workbench-private-migration", "source": "owner", "pr": 20,
            "accepted_head": "0cad29a1b1373343d20f295933f05f22807afd3a",
            "accepted": True, "acceptance_ref": "fixture acceptance", "kind": "feature",
            "note": "桌面发行能力迁入私有主仓并变更升级渠道",
            "request_ref": "站长授权", "authorization": {a: "fixture" for a in
                ("merge", "package", "publish", "github_release", "push_release_docs", "merge_release_docs")},
        }],
    }

cfg = {
    "initial_base": "d211b9f58361d4331c049151a163781ec1840e7b",
    "initial_version": "0.3.0",
    "migration_rollback_base": {"0.3.0": SOURCE},
    "update_public_key": "N9S/fLXrdXtKzmxO8kj4fyRp2dmB7G5f0xkQE3XegGe6tjNWso4kIq52F6NkYo52PC5yzVZCaN1/YCfulKj9SA==",
    "control_public_key": "5mnV1z0O7aw8e5rv6DiCOZw2Z/DIQdzJkiCrmVNm+S47DfcQKVphP3eRdQzuKvMM+aHndxPvQ0Lyn8FGnzIudA==",
    "builder_public_key": "BManIkjugJhcYmlG2SnKiz88vAd9QvKq8Si/xVdV2xjOXiUzA33D0v2gWYDD5bJEEnVoA+0wq4d5PjlzMBDwUw==",
}
plan, _ = flow.prepare(batch(), cfg, Forge(), Origin(), flow.public(cfg["update_public_key"]))
assert plan["version"] == "0.3.0"
assert plan["rollback_from"] == ["0.1.5"]
assert plan["rollback_source"] == SOURCE

with tempfile.TemporaryDirectory() as tmp:
    workspace = Path(tmp)
    request = Path(tmp) / "build-request.json"
    request.write_text(json.dumps({**plan, "snapshot": plan["snapshot"]}), encoding="utf-8")
    build_cfg = {
        "steps": [{"name": "rollback-rehearsal", "argv": [
            "python", "{stage}/desktop-packaging/rollback_rehearsal.py",
            "--stage", "{stage}", "--versions", "{rollback_from}",
            "--snapshot", "{snapshot}", "--out", "{stage}/rollback-evidence",
            "--rollback-source", "{rollback_source_path}"], "timeout_seconds": 1, "outputs": []}],
        "receipt": {},
    }
    cfg_path = Path(tmp) / "build-config.json"
    cfg_path.write_text(json.dumps(build_cfg), encoding="utf-8")
    # Only exercise token binding; do not run the step.
    values = {"snapshot": plan["snapshot"], "version": plan["version"], "batch": plan["batch"],
              "stage": str(workspace), "rollback_from": ",".join(plan["rollback_from"]),
              "rollback_source_path": str(workspace / "rollback-source.json")}
    bound = release_build.substitute(build_cfg["steps"][0]["argv"][-1], values)
    assert bound == str(workspace / "rollback-source.json")

    class Args:
        rollback_source = Path(tmp) / "source.json"
    Args.rollback_source.write_text(json.dumps(SOURCE), encoding="utf-8")
    assert rollback_rehearsal.rollback_source(Args(), "0.1.5") == SOURCE
    bad = dict(SOURCE, repo="PigeonAI-Yang/yangmao-ops")
    Args.rollback_source.write_text(json.dumps(bad), encoding="utf-8")
    try:
        rollback_rehearsal.rollback_source(Args(), "0.1.5")
    except flow.Blocked:
        pass
    else:
        raise AssertionError("wrong migration repo must be refused")

print("release-chain migration source checks passed")
