# -*- coding: utf-8 -*-
"""Batch 4 orchestrator (WB-20261209-4) — clean, no transport patches.

PR#4+PR#5 merged; snapshot re-baselined to a89b5b16 per CTO ruling (msg_074698f04410).
# WB-20261209-2 left as blocked terminal record; this batch builds from a89b5b16 from scratch.
Zero-human verification discipline: any patching/manual fill-in means failure;
halt and report instead.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

# Runner packaging = public repo main @ snapshot a89b5b16 (PR#4 fixes included).
PACKAGING = Path(r"J:\PigeonYang\release-runner\src-checkout\packaging")
RUNNER = Path(r"J:\PigeonYang\release-runner")
sys.path.insert(0, str(PACKAGING))
sys.path.insert(0, str(RUNNER))

os.environ.setdefault("HTTPS_PROXY", "http://127.0.0.1:17890")
os.environ.setdefault("HTTP_PROXY", "http://127.0.0.1:17890")

import release_flow as flow
import release_build

BATCH = "WB-20261209-4"
RUNNER_CONFIG = RUNNER / "runner-config.json"
BUILD_CONFIG = RUNNER / "build-config.json"
WORKSPACE = RUNNER / ("workspace-" + BATCH)
INPUTS = RUNNER / "inputs"
KEY_INJECTION = RUNNER / "key-injection"
CONTROL_KEY_ORIGIN = Path(r"C:\Users\yangda01\AppData\Local\YangmaoWorkbenchControlSigning\control-p256.pem")
UPDATE_KEY_ORIGIN = Path(r"C:\Users\yangda01\AppData\Local\YangmaoWorkbenchPublicSigning\update-p256.pem")
BUILDER_KEY_ORIGIN = Path(r"C:\Users\yangda01\AppData\Local\YangmaoWorkbenchBuilderSigning\builder-p256.pem")
UPDATE_PUBKEY = (PACKAGING / "update-public-key.txt").read_text(encoding="utf-8").strip()


def log(msg):
    print(f"[orchestrate4] {msg}", flush=True)


def cycle():
    import release_runner
    report = release_runner.runner_cycle(RUNNER_CONFIG)
    entry = next((b for b in report["batches"] if b["batch"] == BATCH), None)
    return report, entry


def reconcile_registry():
    """Seal batch acceptance record from registry into inbox (control key injected for seal only)."""
    import release_export
    key_bytes = CONTROL_KEY_ORIGIN.read_bytes()
    try:
        outcomes = release_export.reconcile(RUNNER / "registry", RUNNER, key_pem_bytes=key_bytes)
    finally:
        key_bytes = None
    print(json.dumps(outcomes, ensure_ascii=False, indent=1), flush=True)
    target = [o for o in outcomes if o.get("batch") == BATCH]
    if not target or target[0].get("status") not in ("sealed", "already_sealed"):
        log("reconcile failed to seal batch")
        return False
    return True


def copy_inputs():
    wb = WORKSPACE / "workbench"
    for name in ("seed", "runtime", "site"):
        src = INPUTS / name
        dst = wb / name
        if not dst.exists():
            shutil.copytree(src, dst)
            log(f"inputs copied: {name}")
    redist_src = INPUTS / "redist"
    redist_dst = WORKSPACE / "redist"
    if not redist_dst.exists():
        shutil.copytree(redist_src, redist_dst)
        log("inputs copied: redist")


def inject_update_key():
    KEY_INJECTION.mkdir(exist_ok=True)
    target = KEY_INJECTION / "update-p256.pem"
    shutil.copy2(UPDATE_KEY_ORIGIN, target)
    os.chmod(target, 0o600)
    log("update key injected into private injection dir")
    return target


def shred_injected_key():
    target = KEY_INJECTION / "update-p256.pem"
    if target.exists():
        data = target.read_bytes()
        target.write_bytes(b"\x00" * len(data))
        target.unlink()
        log("injected update key shredded")


def seal_build_receipt():
    unsigned = RUNNER / "inbox" / BATCH / "build-receipt.unsigned.json"
    doc = json.loads(unsigned.read_bytes())
    key_dir = Path(tempfile.mkdtemp(prefix="wb-builder-key-"))
    key_copy = key_dir / "builder-p256.pem"
    shutil.copy2(BUILDER_KEY_ORIGIN, key_copy)
    try:
        from cryptography.hazmat.primitives import serialization
        key = serialization.load_pem_private_key(key_copy.read_bytes(), password=None)
        sealed = flow.signer.seal(key, doc)
        raw = json.dumps(sealed, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    finally:
        data = key_copy.read_bytes()
        key_copy.write_bytes(b"\x00" * len(data))
        key_copy.unlink()
        key_dir.rmdir()
    out = RUNNER / "inbox" / BATCH / "build.signed.json"
    out.write_bytes(raw)
    config = json.loads(RUNNER_CONFIG.read_bytes())
    opened = flow.opened(flow.public(config["builder_public_key"]), raw)
    assert opened["schema"] == "workbench.build-receipt.v1" and opened["batch"] == BATCH
    log(f"build receipt sealed+verified: sha256={opened['sha256'][:16]} size={opened['size']}")


def copy_artifacts():
    inbox = RUNNER / "inbox" / BATCH
    setup = WORKSPACE / "YangmaoWorkbench-Setup-x64.exe"
    bundle = WORKSPACE / "workbench" / "bundle.json"
    shutil.copy2(setup, inbox / "YangmaoWorkbench-Setup-x64.exe")
    shutil.copy2(bundle, inbox / "bundle.json")
    log(f"artifacts copied to inbox (setup {setup.stat().st_size} bytes)")


def main():
    phase = sys.argv[1] if len(sys.argv) > 1 else "all"
    log(f"phase={phase} batch={BATCH}")
    os.environ["PSModulePath"] = ";".join([
        r"C:\Program Files\WindowsPowerShell\Modules",
        r"C:\WINDOWS\system32\WindowsPowerShell\v1.0\Modules",
        r"C:\Users\yangda01\Documents\WindowsPowerShell\Modules",
        r"C:\Users\yangda01\Documents\PowerShell\Modules",
        r"C:\Program Files\PowerShell\Modules",
        r"c:\program files\powershell\7\Modules",
    ])
    os.environ["YANGMAO_UPDATE_PUBLIC_KEY_BASE64"] = UPDATE_PUBKEY
    os.environ["CARGO_NET_GIT_FETCH_WITH_CLI"] = "true"

    if phase in ("all", "reconcile"):
        ok = reconcile_registry()
        if phase == "reconcile":
            return 0 if ok else 2

    if phase in ("all", "prepare"):
        for attempt in range(12):
            report, entry = cycle()
            status = entry.get("status") if entry else "absent"
            log(f"cycle status: {status} published={entry.get('published') if entry else '-'}")
            if entry and entry.get("status") == "waiting_for_build":
                break
            if entry and entry.get("status") in ("blocked", "waiting_for_snapshot_acceptance",
                                                 "waiting_for_readback", "waiting_for_authorization",
                                                 "waiting_for_signer", "waiting_for_release_config"):
                detail = json.dumps(entry, ensure_ascii=False)[:800]
                log(f"HALT at resume stage: {detail}")
                return 3
            if entry and entry.get("published"):
                log("already published?!")
                return 0
        else:
            log("never reached waiting_for_build")
            return 4
        log("reached build handoff")
        if phase == "prepare":
            return 0

    if phase in ("all", "build"):
        WORKSPACE.mkdir(parents=True, exist_ok=True)
        copy_inputs()
        request_path = RUNNER / "state" / BATCH / "build-request.json"
        log("starting checkpointed build chain (cargo compile ~30-60min expected)...")
        # 工具链身份留痕：编排层已归拢进 yangmao-ops packaging-runner/（CTO 裁决，
        # 孤儿文件不许存在），receipt 记录其 commit SHA 作为编排链身份。
        probe = subprocess.run(["git", "-C", r"J:\PigeonYang\yangmao-ops", "rev-parse", "HEAD"],
                               capture_output=True, text=True)
        runner_commit = probe.stdout.strip() if probe.returncode == 0 else None
        if runner_commit:
            log(f"packaging-runner orchestration commit: {runner_commit}")
        else:
            log("WARN: could not resolve packaging-runner commit - toolchain.runner field will be absent")
        result = release_build.build(str(request_path), str(BUILD_CONFIG), str(WORKSPACE),
                                     runner_commit=runner_commit)
        log(f"build chain result: {result['status']} receipt={result['receipt']}")
        seal_build_receipt()
        copy_artifacts()
        if phase == "build":
            return 0

    if phase in ("all", "publish"):
        # NO patch_upload() — the five defect fixes are in the snapshot itself.
        injected = inject_update_key()
        try:
            report, entry = cycle()
            status = entry.get("status") if entry else "absent"
            log(f"publish cycle status: {status}")
            print(json.dumps(entry, ensure_ascii=False, indent=1)[:2000], flush=True)
            if entry and entry.get("status") == "complete":
                log("RELEASE COMPLETE")
                return 0
            if entry and entry.get("published"):
                log("published (display pending)")
                return 0
            return 5
        finally:
            shred_injected_key()
    return 0


if __name__ == "__main__":
    sys.exit(main() or 0)
