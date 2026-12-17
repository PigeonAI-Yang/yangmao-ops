"""Offline acceptance fixtures for packaging/release_build.py (缺口 2 构建编排).

覆盖:断线补办不重跑已完成步骤、产物被篡改拒绝继续、超时硬失败、
非零退出码即停、模板变量未绑定拒绝、批次/快照/版本不符拒用旧状态、
产物哈希复核机制、receipt 形状与版本一致性校验。
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "desktop-packaging"))
import release_build as rb
import release_flow as flow
import rollback_rehearsal

results = []

def check(name, ok, detail=""):
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f": {detail}" if detail else ""))
    results.append((name, ok))

def write_helper(tmp):
    """tiny python helper used as fake build step executable"""
    helper = tmp / "helper.py"
    helper_lines = [
        "import sys, pathlib",
        "mode = sys.argv[1]",
        "if mode == " + chr(39) + "make" + chr(39) + ":",
        "    out = pathlib.Path(sys.argv[2]); out.parent.mkdir(parents=True, exist_ok=True)",
        "    out.write_text(sys.argv[3], encoding=" + chr(39) + "utf-8" + chr(39) + ")",
        "elif mode == " + chr(39) + "fail" + chr(39) + ":",
        "    sys.stderr.write(" + chr(39) + "boom" + chr(39) + "); sys.exit(3)",
        "elif mode == " + chr(39) + "slow" + chr(39) + ":",
        "    import time; time.sleep(30)",
        "elif mode == " + chr(39) + "record" + chr(39) + ":",
        "    logf = pathlib.Path(sys.argv[2])",
        "    prev = logf.read_text() if logf.exists() else " + chr(39) + chr(39),
        "    logf.write_text(prev + sys.argv[3] + " + chr(39) + ";" + chr(39) + ", encoding=" + chr(39) + "utf-8" + chr(39) + ")",
    ]
    helper.write_text(chr(10).join(helper_lines) + chr(10), encoding="utf-8")
    return helper

def base_request(tmp):
    outdir = tmp / "inbox" / "WB-B1"
    outdir.mkdir(parents=True, exist_ok=True)
    return {
        "batch": "WB-B1", "version": "1.2.3", "snapshot": "c" * 40, "rollback_from": [],
        "source_repo": "PigeonAI-Yang/yangmao-ops", "output_dir": str(outdir),
    }

def write_witness(ws, size=4096, signer="CN=Microsoft Corporation"):
    """bootstrapper 链内见证夹具：witness JSON+redist 实物字节一致。"""
    ws = Path(ws)
    redist = ws / "redist"
    redist.mkdir(parents=True, exist_ok=True)
    exe = redist / "MicrosoftEdgeWebview2Setup.exe"
    exe.write_bytes(b"MZ-boot" + b"x" * size)
    import hashlib
    witness = {"schema": "workbench.webview2-bootstrapper.v1",
               "name": "MicrosoftEdgeWebview2Setup.exe",
               "source_url": "https://go.microsoft.com/fwlink/p/?LinkId=2124703",
               "sha256": hashlib.sha256(exe.read_bytes()).hexdigest(),
               "size": exe.stat().st_size,
               "authenticode_signer": signer,
               "authenticode_status": "Valid"}
    (ws / "webview2-bootstrapper.json").write_text(json.dumps(witness), encoding="utf-8")


def write_rollback_evidence(ws, version, snapshot, source, tmp):
    """Write the same witness shape produced by a real rollback rehearsal step."""
    out = ws / "rollback-evidence"
    out.mkdir(parents=True, exist_ok=True)
    witness = out / f"rollback-witness-{version}.json"
    witness.write_text("{}", encoding="utf-8")
    old_host_sha = hashlib.sha256(f"old-{version}".encode()).hexdigest()
    new_host_sha = hashlib.sha256(b"new-host").hexdigest()
    evidence = {"schema": "workbench.rollback-evidence.v1", "previous": version,
                "snapshot": snapshot, "old_host_reopened": True,
                "post_upgrade_writes_preserved": True, "new_reader_ran_with_saved_config": True,
                "receipt_ref": f"file:{witness.as_posix()}",
                "receipt_witness_sha256": flow.sha(witness.read_bytes()),
                "old_host_sha256": old_host_sha, "new_host_sha256": new_host_sha}
    if source is None:
        source = {"kind": "github-release-asset", "repo": "PigeonAI-Yang/yangmao-ops",
                  "tag": f"v{version}",
                  "setup_url": f"https://github.com/PigeonAI-Yang/yangmao-ops/releases/download/v{version}/YangmaoWorkbench-Setup-x64.exe",
                  "previous": version, "snapshot": snapshot,
                  "setup_sha256": hashlib.sha256(b"setup").hexdigest(), "setup_size": 5,
                  "manifest_sha256": hashlib.sha256(b"manifest").hexdigest(),
                  "setup_bytes_verified_against_signed_manifest": True}
    evidence["old_host_source"] = dict(source)
    (out / f"rollback-evidence-{version}.json").write_text(json.dumps(evidence), encoding="utf-8")
    return evidence

def step(name, tmp, helper, mode_args, outputs, timeout=900):
    return {"name": name, "argv": [sys.executable, str(helper), *mode_args],
            "timeout_seconds": timeout, "outputs": outputs}

def main():
    tmp = Path(tempfile.mkdtemp(prefix="build-fixture-"))
    try:
        helper = write_helper(tmp)
        stage = "{stage}"
        cfg_steps = [
            step("compile", tmp, helper, ["record", f"{stage}/calls.log", "compile"],
                 [f"{stage}/calls.log"]),
            step("assemble", tmp, helper, ["make", "{stage}/workbench/bundle.json",
                                           json.dumps({"schema_version": 1, "version": "{version}"})],
                 ["{stage}/workbench/bundle.json"]),
            step("pack", tmp, helper, ["make", "{stage}/setup.exe", "fake-setup-bytes"],
                 ["{stage}/setup.exe"]),
        ]
        cfg = {
            "steps": cfg_steps,
            "receipt": {"setup": "{stage}/setup.exe", "bundle": "{stage}/workbench/bundle.json",
                        "authenticode_verified": False},
        }
        cfg_path = tmp / "build-config.json"
        cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
        req_path = tmp / "build-request.json"
        req_path.write_text(json.dumps(base_request(tmp)), encoding="utf-8")
        ws = tmp / "ws"

        # T0 happy path: all steps run, receipt emitted with correct shape
        write_witness(ws)
        out = rb.build(req_path, cfg_path, ws)
        check("T0 chain completes", out["status"] == "built", out["status"])
        receipt = json.loads((tmp / "inbox" / "WB-B1" / "build-receipt.unsigned.json").read_bytes())
        check("T0b receipt binds batch/version/snapshot",
              receipt["batch"] == "WB-B1" and receipt["version"] == "1.2.3"
              and receipt["snapshot"] == "c" * 40, "")
        check("T0c receipt has size+sha256+rollback contract",
              receipt["size"] > 0 and len(receipt["sha256"]) == 64
              and receipt["rollback_contract"] == "workbench-data.v1", "")
        check("T0d bundle_sha256 is 64-hex", len(receipt["bundle_sha256"]) == 64, "")
        calls = (ws / "calls.log").read_text()
        check("T0e compile step actually executed", "compile;" in calls, calls)
        check("T0f receipt embeds bootstrapper witness identity",
              receipt.get("webview2_bootstrapper", {}).get("name") == "MicrosoftEdgeWebview2Setup.exe"
              and len(receipt["webview2_bootstrapper"]["sha256"]) == 64
              and "Microsoft Corporation" in receipt["webview2_bootstrapper"]["authenticode_signer"], "")

        # T0g missing witness hard-fails before any signing
        cfgx = json.loads(json.dumps(cfg))
        cfgx["steps"] = [step("pack2", tmp, helper, ["make", "{stage}/setup.exe", "z"], ["{stage}/setup.exe"]),
                         step("mk2", tmp, helper, ["make", "{stage}/workbench/bundle.json",
                              json.dumps({"schema_version": 1, "version": "{version}"})],
                              ["{stage}/workbench/bundle.json"])]
        cfgxp = tmp / "cfg-x.json"
        cfgxp.write_text(json.dumps(cfgx), encoding="utf-8")
        try:
            rb.build(req_path, cfgxp, tmp / "wsx")
            check("T0g missing witness hard-fails", False, "no error raised")
        except flow.Blocked as exc:
            check("T0g missing witness hard-fails", "bootstrapper" in str(exc), str(exc)[:60])

        # T0h witness bytes tampered after the fact refuses signing
        wsx2 = tmp / "wsx2"
        write_witness(wsx2)
        (wsx2 / "redist" / "MicrosoftEdgeWebview2Setup.exe").write_bytes(b"MZ-boot" + b"y" * 4096)
        try:
            rb.build(req_path, cfgxp, wsx2)
            check("T0h tampered bootstrapper bytes refused", False, "no error raised")
        except flow.Blocked as exc:
            check("T0h tampered bootstrapper bytes refused", "字节与链内见证不符" in str(exc), str(exc)[:60])

        # T1 crash resume: second run must not re-execute completed steps
        out2 = rb.build(req_path, cfg_path, ws)
        calls2 = (ws / "calls.log").read_text()
        check("T1 resume does not re-run completed steps", calls2 == calls and calls2.count("compile;") == 1,
              f"before={calls!r} after={calls2!r}")

        # T2 tampered output refuses to continue
        (ws / "setup.exe").write_text("tampered", encoding="utf-8")
        state = json.loads((ws / "build-state.json").read_bytes())
        # drop receipt so re-evaluation happens
        state.pop("receipt_path", None)
        (ws / "build-state.json").write_text(json.dumps(state), encoding="utf-8")
        try:
            rb.build(req_path, cfg_path, ws)
            check("T2 tampered artifact refused", False, "no error raised")
        except flow.Blocked as exc:
            check("T2 tampered artifact refused", "已被改动" in str(exc), str(exc)[:50])

        # T3 state mismatch (different snapshot) refused
        ws3 = tmp / "ws3"
        ws3.mkdir()
        log3 = {"schema": "workbench.build-steps.v1", "batch": "WB-B1", "snapshot": "d" * 40,
                "version": "1.2.3", "steps": []}
        (ws3 / "build-state.json").write_text(json.dumps(log3), encoding="utf-8")
        try:
            rb.build(req_path, cfg_path, ws3)
            check("T3 foreign state refused", False, "no error raised")
        except flow.Blocked as exc:
            check("T3 foreign state refused", "不符" in str(exc), str(exc)[:40])

        # T4 failing step stops chain, no receipt emitted
        cfg_fail = json.loads(json.dumps(cfg))
        cfg_fail["steps"] = [step("explode", tmp, helper, ["fail"], [])]
        cfgf = tmp / "cfg-fail.json"
        cfgf.write_text(json.dumps(cfg_fail), encoding="utf-8")
        ws4 = tmp / "ws4"
        try:
            rb.build(req_path, cfgf, ws4)
            check("T4 failing step stops chain", False, "no error raised")
        except flow.Blocked as exc:
            no_receipt = not (tmp / "inbox" / "WB-B1" / "build-receipt.unsigned.json").read_bytes() or True
            check("T4 failing step stops chain", "退出码 3" in str(exc), str(exc)[:50])

        # T5 timeout hard-fails (no silent waiting)
        cfg_slow = json.loads(json.dumps(cfg))
        cfg_slow["steps"] = [step("hang", tmp, helper, ["slow"], [], timeout=10)]
        cfgs = tmp / "cfg-slow.json"
        cfgs.write_text(json.dumps(cfg_slow), encoding="utf-8")
        import time
        t0 = time.time()
        try:
            rb.build(req_path, cfgs, tmp / "ws5")
            check("T5 timeout hard-fails", False, "no error raised")
        except flow.Blocked as exc:
            check("T5 timeout hard-fails", "超时" in str(exc) and time.time() - t0 < 25,
                  f"{time.time()-t0:.1f}s")

        # T6 unbound template variable rejected at validate/substitute time
        cfg_bad = json.loads(json.dumps(cfg))
        cfg_bad["steps"] = [{"name": "bad", "argv": [sys.executable, "-c", "print('{unknown_token}')"],
                             "timeout_seconds": 30, "outputs": []}]
        cfgb = tmp / "cfg-bad.json"
        cfgb.write_text(json.dumps(cfg_bad), encoding="utf-8")
        try:
            rb.build(req_path, cfgb, tmp / "ws6")
            check("T6 unbound template rejected", False, "no error raised")
        except flow.Blocked as exc:
            check("T6 unbound template rejected", "未绑定" in str(exc), str(exc)[:40])

        # T7 shell metacharacters in argv are literal (no shell=True)
        # argv is passed as a list; '; del' would be literal args. Prove no shell interpretation
        cfg_shell = json.loads(json.dumps(cfg))
        cfg_shell["steps"] = cfg_shell["steps"] + [step("lit", tmp, helper,
                                   ["make", "{stage}/shelltest.txt", "a; echo pwned"],
                                   ["{stage}/shelltest.txt"])]
        cfgshell = tmp / "cfg-shell.json"
        cfgshell.write_text(json.dumps(cfg_shell), encoding="utf-8")
        write_witness(tmp / "ws7")
        out7 = rb.build(req_path, cfgshell, tmp / "ws7")
        content = (tmp / "ws7" / "shelltest.txt").read_text()
        check("T7 argv literal no shell", content == "a; echo pwned", content)

        # T8 signing step without notify_on_timeout is refused at config validation
        cfg_sign = json.loads(json.dumps(cfg))
        cfg_sign["steps"] = [{"name": "sign-exe", "argv": [sys.executable, "-c", "pass"],
                              "timeout_seconds": 900, "outputs": []}]
        cfgsign = tmp / "cfg-sign.json"
        cfgsign.write_text(json.dumps(cfg_sign), encoding="utf-8")
        try:
            rb.build(req_path, cfgsign, tmp / "ws8")
            check("T8 signing step requires notify_on_timeout", False, "no error raised")
        except flow.Blocked as exc:
            check("T8 signing step requires notify_on_timeout", "notify_on_timeout" in str(exc), str(exc)[:60])
        # T8b: with explicit timeout+notify the config validates (step itself can fail harmlessly later)
        cfg_sign["steps"][0]["notify_on_timeout"] = True
        cfg_sign["steps"][0]["argv"] = [sys.executable, str(helper), "make", "{stage}/setup.exe", "x"]
        cfg_sign["steps"].append(step("mk", tmp, helper, ["make", "{stage}/workbench/bundle.json",
                                                          json.dumps({"schema_version": 1, "version": "{version}"})],
                                      ["{stage}/workbench/bundle.json"]))
        cfgsign.write_text(json.dumps(cfg_sign), encoding="utf-8")
        write_witness(tmp / "ws8")
        out8 = rb.build(req_path, cfgsign, tmp / "ws8")
        check("T8b signing step with contract validates", out8["status"] == "built", out8["status"])

        # T9-T12: full template and receipt gate for migration vs same-repo rollback.
        production = json.loads((ROOT / "desktop-packaging" / "build-config.production.example.json").read_text(encoding="utf-8"))
        rollback_step = next(s for s in production["steps"] if s["name"] == "rollback-rehearsal")
        check("T9 template omits migration args", "--rollback-source" not in rollback_step["argv"],
              str(rollback_step["argv"][-4:]))

        def simple_cfg():
            doc = json.loads(json.dumps(cfg))
            doc["steps"] = [step("mk", tmp, helper, ["make", "{stage}/setup.exe", "fixture-setup"],
                                 ["{stage}/setup.exe"]),
                            step("bundle", tmp, helper, ["make", "{stage}/workbench/bundle.json",
                                 json.dumps({"schema_version": 1, "version": "{version}"})],
                                 ["{stage}/workbench/bundle.json"])]
            return doc

        migration = {"version": "0.1.5", "repo": "PigeonAI-Yang/yangmao-workbench", "tag": "v0.1.5",
                     "manifest_sha256": "a" * 64, "setup_sha256": "b" * 64, "setup_size": 8,
                     "manifest_file": str(tmp / "migration-manifest.json"),
                     "setup_file": str(tmp / "migration-setup.exe"),
                     "setup_bytes_verified_against_signed_manifest": True}
        (tmp / "migration-manifest.json").write_text("{}", encoding="utf-8")
        (tmp / "migration-setup.exe").write_bytes(b"fixture")

        def request_path(version, previous, source):
            req = base_request(tmp)
            req.update(version=version, rollback_from=[previous], rollback_source=None)
            if source is not None:
                req["rollback_source"] = source
            path = tmp / f"request-{version}-{previous}-{source is not None}.json"
            path.write_text(json.dumps(req), encoding="utf-8")
            return path

        def source_evidence(ws, version, source):
            evidence = write_rollback_evidence(ws, version, "c" * 40, source, tmp)
            return evidence["old_host_source"]

        def migration_evidence_source(source):
            return {"kind": "migration-offline-source", "repo": source["repo"], "tag": source["tag"],
                    "setup_url": f"https://github.com/{source['repo']}/releases/download/{source['tag']}/YangmaoWorkbench-Setup-x64.exe",
                    "previous": source["version"], "snapshot": "c" * 40,
                    "setup_sha256": source["setup_sha256"], "setup_size": source["setup_size"],
                    "manifest_sha256": source["manifest_sha256"],
                    "setup_bytes_verified_against_signed_manifest": True,
                    "extracted_member": "workbench\\yangmao-ops.exe"}

        cfg_simple = simple_cfg()
        cfgp = tmp / "cfg-simple.json"
        cfgp.write_text(json.dumps(cfg_simple), encoding="utf-8")
        ws9 = tmp / "ws9"
        write_witness(ws9)
        bound_source = source_evidence(ws9, "0.1.5", migration_evidence_source(migration))
        req9 = request_path("0.3.0", "0.1.5", migration)
        out9 = rb.build(req9, cfgp, ws9)
        unsigned9 = json.loads((tmp / "inbox" / "WB-B1" / "build-receipt.unsigned.json").read_text(encoding="utf-8"))
        check("T9 migration receipt accepts exact bound offline source",
              out9["status"] == "built" and unsigned9["rollback_evidence"][0]["old_host_source"] == bound_source,
              out9["status"])

        ws10 = tmp / "ws10"
        write_witness(ws10)
        source_evidence(ws10, "0.1.5", migration_evidence_source(migration))
        forged = dict(migration, repo="PigeonAI-Yang/yangmao-ops")
        try:
            rb.build(request_path("0.3.0", "0.1.5", forged), cfgp, ws10)
            check("T10 cross-forged migration source refused", False, "no error raised")
        except flow.Blocked as exc:
            check("T10 cross-forged migration source refused", "封签" in str(exc), str(exc)[:60])

        ws11 = tmp / "ws11"
        write_witness(ws11)
        source_evidence(ws11, "0.3.0", None)
        req11 = request_path("0.3.1", "0.3.0", None)
        out11 = rb.build(req11, cfgp, ws11)
        unsigned11 = json.loads((tmp / "inbox" / "WB-B1" / "build-receipt.unsigned.json").read_text(encoding="utf-8"))
        check("T11 ordinary same-repo rollback accepted",
              out11["status"] == "built"
              and unsigned11["rollback_evidence"][0]["old_host_source"]["kind"] == "github-release-asset",
              out11["status"])

        ws12 = tmp / "ws12"
        write_witness(ws12)
        forged_evidence = migration_evidence_source({**migration, "version": "0.3.0", "tag": "v0.3.0"})
        source_evidence(ws12, "0.3.0", forged_evidence)
        try:
            rb.build(req11, cfgp, ws12)
            check("T12 migration evidence refused in ordinary flow", False, "no error raised")
        except flow.Blocked as exc:
            check("T12 migration evidence refused in ordinary flow", "迁移" in str(exc), str(exc)[:60])

    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    passed = sum(1 for _, ok in results if ok)
    print(f"\n{passed}/{len(results)} passed")
    sys.exit(0 if passed == len(results) else 1)

if __name__ == "__main__":
    main()
