"""Isolated acceptance for sealed batch retirement under one shared runner state."""
import base64
import hashlib
import json
import sys
import tempfile
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "desktop-packaging"))
sys.path.insert(0, str(ROOT / "packaging-runner"))
import release_export
import release_flow as flow
import release_resume
import release_runner

results = []
def check(name, ok, detail=""):
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f": {detail}" if detail else ""))
    results.append((name, ok))

def pin(key):
    n = key.public_key().public_numbers()
    return flow.signer.b64(n.x.to_bytes(32, "big") + n.y.to_bytes(32, "big"))

def record(batch, snapshot, expires):
    return {"schema": "workbench.acceptance-record.v1", "repo": "PigeonAI-Yang/yangmao-ops",
            "batch": batch, "expires_at": expires, "snapshot": snapshot,
            "snapshot_acceptance_ref": f"fixture acceptance {batch}",
            "requests": [{"id": f"OWNER-{batch}", "source": "owner", "request_ref": "fixture",
                          "pr": 20, "accepted_head": "a" * 40, "accepted": True,
                          "acceptance_ref": "fixture", "kind": "feature", "note": "测试批次",
                          "authorization": {a: "fixture" for a in
                              ("merge", "package", "publish", "github_release",
                               "push_release_docs", "merge_release_docs")}}]}

def main():
    with tempfile.TemporaryDirectory(prefix="release-retire-") as tmp:
        root = Path(tmp)
        registry = root / "registry"; registry.mkdir()
        control = ec.generate_private_key(ec.SECP256R1())
        pem = root / "control.pem"
        pem.write_bytes(control.private_bytes(serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
        config = {"repo": "PigeonAI-Yang/yangmao-ops", "runner_dir": str(root),
                  "fixture_mode": False, "control_public_key": pin(control),
                  "update_public_key": pin(ec.generate_private_key(ec.SECP256R1())),
                  "builder_public_key": pin(ec.generate_private_key(ec.SECP256R1())),
                  "manifest_url": "https://updates.example.test/latest.json"}
        cfg = root / "config.json"; cfg.write_bytes(flow.wire(config))
        (root / "release-lock.sqlite").touch()
        snapshot = "b" * 40
        old, new = "WB-20261217-1", "WB-20261217-2"
        (registry / f"{old}.json").write_bytes(flow.wire(record(old, snapshot, "2099-01-01T00:00:00Z")))
        outcomes = release_export.reconcile(registry, root, signer_pem_path=pem)
        check("T0 old sealed", outcomes[0]["status"] == "sealed", outcomes[0]["status"])
        raw = (root / "inbox" / old / "intent.signed.json").read_bytes()
        document = flow.opened(control.public_key(), raw)
        intent_sha = flow.sha(flow.wire(document))
        before = hashlib.sha256(raw).hexdigest()
        state_dir = root / "state" / old
        state_dir.mkdir(parents=True, exist_ok=True)
        (state_dir / "continuation.json").write_bytes(flow.wire({
            "request_sha256": flow.content_id({**document, "snapshot": None}),
            "merged": True, "snapshot": snapshot,
            "result": {"batch": old, "status": "waiting_for_build", "published": False}
        }))
        check("T1 staged waiting_for_build",
              json.loads((root / "state" / old / "continuation.json").read_bytes())["result"]["status"]
              == "waiting_for_build")
        check("T2 scanner sees both sealed batches before retirement",
              len(release_runner.scan_inbox_batches(root)) == 1, "one old batch present")

        try:
            flow.retire_batch(cfg, old, snapshot="c" * 40, intent_sha256=intent_sha,
                              authorization_ref="fixture", reason="wrong snapshot")
        except flow.Blocked:
            check("T3 wrong snapshot refused", True)
        else:
            check("T3 wrong snapshot refused", False)
        try:
            flow.retire_batch(cfg, old, snapshot=snapshot, intent_sha256="0" * 64,
                              authorization_ref="fixture", reason="wrong digest")
        except flow.Blocked:
            check("T4 wrong signed intent digest refused", True)
        else:
            check("T4 wrong signed intent digest refused", False)

        try:
            flow.retire_batch(cfg, old, snapshot=snapshot, intent_sha256=intent_sha,
                              authorization_ref="", reason="测试退役")
        except flow.Blocked:
            check("T4a empty termination authorization refused", True)
        else:
            check("T4a empty termination authorization refused", False)
        try:
            flow.retire_batch(cfg, old, snapshot=snapshot, intent_sha256=intent_sha,
                              authorization_ref="owner:fixture-retire", reason="")
        except flow.Blocked:
            check("T4b empty reason refused", True)
        else:
            check("T4b empty reason refused", False)
        retired = flow.retire_batch(cfg, old, snapshot=snapshot, intent_sha256=intent_sha,
                                    authorization_ref="owner:fixture-retire", reason="测试退役")
        check("T5 retire sealed unpublished batch", retired["status"] == "retired", retired["status"])
        marker = root / "retired" / f"{old}.json"
        check("T6 signed original preserved", hashlib.sha256((root / "inbox" / old / "intent.signed.json").read_bytes()).hexdigest() == before)
        check("T7 scanner excludes retired batch", release_runner.scan_inbox_batches(root) == [])
        result = release_resume.resume(cfg, "release", old, None)
        check("T8 direct resume refused", result["status"] == "retired", result["status"])
        reconcile_again = release_export.reconcile(registry, root, signer_pem_path=pem)
        check("T9 reconciliation skips retired batch",
              any(o.get("batch") == old and o.get("status") == "retired" for o in reconcile_again)
              and hashlib.sha256((root / "inbox" / old / "intent.signed.json").read_bytes()).hexdigest() == before)
        again = flow.retire_batch(cfg, old, snapshot=snapshot, intent_sha256=intent_sha,
                                  authorization_ref="owner:fixture-retire", reason="测试退役")
        check("T10 repeated retirement idempotent", again["status"] == "already_retired", again["status"])
        try:
            flow.retire_batch(cfg, old, snapshot=snapshot, intent_sha256=intent_sha,
                              authorization_ref="owner:fixture-different", reason="测试退役")
        except flow.Blocked:
            check("T10a different authorization cannot reuse marker", True)
        else:
            check("T10a different authorization cannot reuse marker", False)

        (registry / f"{new}.json").write_bytes(flow.wire(record(new, snapshot, "2099-01-01T00:00:00Z")))
        release_export.reconcile(registry, root, signer_pem_path=pem)
        check("T11 new batch sealed", (root / "inbox" / new / "intent.signed.json").is_file())
        check("T12 new batch is the only scanner candidate", release_runner.scan_inbox_batches(root) == [new])
        new_raw = (root / "inbox" / new / "intent.signed.json").read_bytes()
        check("T13 distinct sealed bytes", new_raw != raw)

        missing_lock = root / "no-lock-runner"
        missing_lock.mkdir()
        missing_cfg = missing_lock / "config.json"
        missing_cfg.write_bytes(flow.wire({**config, "runner_dir": str(missing_lock)}))
        (registry / f"{new}.json").write_bytes(flow.wire(record(new, snapshot, "2099-01-01T00:00:00Z")))
        test_doc = flow.opened(control.public_key(), (root / "inbox" / new / "intent.signed.json").read_bytes())
        try:
            flow.retire_batch(missing_cfg, new, snapshot=snapshot, intent_sha256=flow.sha(flow.wire(test_doc)),
                              authorization_ref="owner:fixture-retire", reason="missing lock")
        except flow.Blocked:
            check("T14z missing shared lock refused", True)
        else:
            check("T14z missing shared lock refused", False)
        (root / "inbox" / new / "intent.signed.json").unlink(missing_ok=True)
        release_export.reconcile(registry, root, signer_pem_path=pem)
        new_raw = (root / "inbox" / new / "intent.signed.json").read_bytes()
        # In-flight and signed-artifact states must be refused.
        new_doc = flow.opened(control.public_key(), new_raw)
        new_state = root / "state" / new / "continuation.json"
        new_state.parent.mkdir(parents=True, exist_ok=True)
        doc = {"request_sha256": flow.content_id({**new_doc, "snapshot": None}),
               "merged": True, "snapshot": snapshot,
               "result": {"batch": new, "status": "publishing", "published": False}}
        doc["result"]["status"] = "publishing"
        new_state.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        try:
            flow.retire_batch(cfg, new, snapshot=snapshot, intent_sha256=flow.sha(flow.wire(new_doc)),
                              authorization_ref="owner:fixture-retire", reason="in flight")
        except flow.Blocked:
            check("T14a publishing status blocks retirement", True)
        else:
            check("T14a publishing status blocks retirement", False)
        doc["result"]["status"] = "waiting_for_build"
        doc["result"]["published"] = True
        new_state.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        try:
            flow.retire_batch(cfg, new, snapshot=snapshot, intent_sha256=flow.sha(flow.wire(new_doc)),
                              authorization_ref="owner:fixture-retire", reason="published")
        except flow.Blocked:
            check("T14c published batch blocks retirement", True)
        else:
            check("T14c published batch blocks retirement", False)
        doc["result"]["published"] = False
        new_state.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")

        # A batch with a build receipt cannot be retired through the unpublished path.
        (root / "inbox" / new / "build.signed.json").write_bytes(b"{}")
        new_doc = flow.opened(control.public_key(), new_raw)
        try:
            flow.retire_batch(cfg, new, snapshot=snapshot, intent_sha256=flow.sha(flow.wire(new_doc)),
                              authorization_ref="owner:fixture-retire", reason="has receipt")
        except flow.Blocked:
            check("T14b build receipt blocks retirement", True)
        else:
            check("T14b build receipt blocks retirement", False)

    passed = sum(1 for _, ok in results if ok)
    print(f"\n{passed}/{len(results)} passed")
    sys.exit(0 if passed == len(results) else 1)

if __name__ == "__main__":
    main()
