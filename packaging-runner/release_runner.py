"""Controlled release runner: single polling entry for accepted-but-unfinished batches.

Implements the CTO adjudication (2026-12-07): one controlled runner periodically
reconciles the trusted registry into signed intents, then resumes every sealed
batch under the shared lock. Immediate wake-up invokes the exact same entry —
there is no second issuance path. Restarting a batch continues its original
checkpoint records; failures stay visible in the report instead of being
silently retried or dropped.
"""
import json
import os
import sys
import tempfile
from pathlib import Path

import release_flow as flow
from release_export import reconcile
from release_resume import resume


def scan_inbox_batches(runner_dir):
    """Batches with a sealed intent in the runner inbox, oldest first."""
    inbox = Path(runner_dir) / "inbox"
    if not inbox.is_dir():
        return []
    batches = []
    retired_dir = Path(runner_dir) / "retired"
    for entry in sorted(inbox.iterdir()):
        if not entry.is_dir():
            continue
        sealed = entry / "intent.signed.json"
        if not sealed.is_file():
            continue
        if (retired_dir / f"{entry.name}.json").is_file():
            continue
        flow.tagged(entry.name)
        batches.append(entry.name)
    return batches


def runner_cycle(config_path, *, registry_dir=None, key_pem_bytes=None, signer_pem_path=None,
                 fixture_path=None, now_mode=None):
    """One polling cycle: reconcile the registry, then resume each sealed batch once.

    Returns a machine-readable report. A batch failure never aborts the cycle —
    it is recorded with its error so the next poll re-drives the same records,
    and the visible reason survives in state/<batch>/continuation.json.
    """
    config_path = Path(config_path)
    config = json.loads(config_path.read_bytes())
    mode = now_mode or ("dev" if config.get("fixture_mode") is True else "release")
    runner_dir = Path(config["runner_dir"])
    flow.require(runner_dir.is_absolute() and runner_dir.is_dir(), "runner_dir 须是已有的受控绝对目录")

    report = {"schema": "workbench.runner-cycle.v1", "reconcile": None, "batches": []}

    if registry_dir:
        outcomes = reconcile(registry_dir, runner_dir, key_pem_bytes=key_pem_bytes,
                             signer_pem_path=signer_pem_path)
        report["reconcile"] = outcomes

    lock_path = Path(runner_dir) / "release-lock.sqlite"
    for batch in scan_inbox_batches(runner_dir):
        try:
            outcome = resume(config_path, mode, batch, fixture_path=fixture_path)
            report["batches"].append({"batch": batch, "status": outcome.get("status"),
                                      "published": outcome.get("published", False)})
        except flow.Blocked as exc:
            report["batches"].append({"batch": batch, "status": "blocked", "error": str(exc)})
        except Exception as exc:  # visible failure, never a silent drop
            report["batches"].append({"batch": batch, "status": "error",
                                      "error": f"{type(exc).__name__}: {exc}"})
    return report


def main():
    import argparse
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--registry-dir", type=Path, help="受信验收登记目录(有则先对账再续办)")
    parser.add_argument("--key-pem-env", help="控制钥注入环境变量名(生产由凭据存储注入)")
    parser.add_argument("--key-pem", type=Path, help="测试用控制钥 PEM")
    parser.add_argument("--fixture", type=Path, help="dev 模式续办夹具")
    args = parser.parse_args()

    key_bytes = None
    pem_path = None
    if args.key_pem_env:
        material = os.environ.get(args.key_pem_env)
        flow.require(material, f"环境变量 {args.key_pem_env} 为空")
        key_bytes = material.encode("utf-8")
    elif args.key_pem:
        pem_path = args.key_pem

    try:
        report = runner_cycle(args.config, registry_dir=args.registry_dir,
                              key_pem_bytes=key_bytes, signer_pem_path=pem_path,
                              fixture_path=args.fixture)
        print(json.dumps(report, ensure_ascii=False, indent=2))
    except flow.Blocked as exc:
        print(json.dumps({"status": "blocked", "error": str(exc)}, ensure_ascii=False))
        sys.exit(2)


if __name__ == "__main__":
    main()
