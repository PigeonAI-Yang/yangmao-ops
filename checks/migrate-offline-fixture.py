#!/usr/bin/env python3
"""Fixture verification for desktop-packaging/migrate-offline.ps1.

Builds an isolated install/data tree, a throwaway P-256 keypair, signed update
envelopes, patched temp copies of the migration script, and stub Setup /
activation commands. Covers staging re-entry, package conflicts, signature and
source rejections, Setup/activation failure, and (with --host-exe) the real
`activate-installed-migration` host path end to end.

Never touches the real install root, the real data directory, the network, or
the production signing key. All keys and payloads are generated per workdir.
"""
import argparse
import base64
import hashlib
import json
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

READER = "yangmao.reader.pyaireader"
OLD_VERSION = "0.1.4"
NEW_VERSION = "0.3.0"
OLD_READER = "0.1.0"
NEW_READER = "0.1.1"
DATA_DIR_NAME = "YangmaoWorkbenchData"
OPS_MANIFEST = "https://github.com/PigeonAI-Yang/yangmao-ops/releases/latest/download/latest.json"
WB_MANIFEST = "https://github.com/PigeonAI-Yang/yangmao-workbench/releases/latest/download/latest.json"
SETUP_NAME = "YangmaoWorkbench-Setup-x64.exe"
REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT = REPO_ROOT / "desktop-packaging" / "migrate-offline.ps1"


def reader_plugin_json(version, protocol="yangmao.reader.sidecar.v1"):
    return json.dumps(
        {
            "schema_version": 1,
            "id": READER,
            "kind": "required-reader",
            "display_name": "Fixture Reader",
            "version": version,
            "entry": {
                "command": "uv",
                "working_dir": "{plugin_root}",
                "args": [
                    "run",
                    "--project",
                    "{plugin_root}",
                    "python",
                    "-m",
                    "pyaireader.sidecar",
                    "--config",
                    "{plugin_data}/reader.json",
                ],
            },
            "uninstall": {"mode": "disable-only", "preserve_data": True},
            "protocol": {
                "schema_version": protocol,
                "health_path": "/reader.health",
                "read_path": "/reader.read",
                "stop_path": "/reader.stop",
            },
        },
        separators=(",", ":"),
    )


def workbench_tree(root, version, reader_version, manifest_url, host_exe=None, reader_protocol="yangmao.reader.sidecar.v1"):
    """Create versions/<version>/workbench with every file Bundle::from_args needs."""
    program = root / "versions" / version
    wb = program / "workbench"
    plugin = wb / "plugins" / READER / reader_version
    files = {
        "bundle.json": json.dumps(
            {
                "schema_version": 1,
                "version": version,
                "reader_version": reader_version,
                "rollback_contract": "workbench-data.v1",
            }
        ),
        "update.json": json.dumps({"manifest_url": manifest_url}),
        "assets/index.html": "<html>fixture</html>",
        "runtime/python.exe": b"fixture-python",
        "runtime/uv.exe": b"fixture-uv",
        "plugins/%s/%s/plugin.json" % (READER, reader_version): reader_plugin_json(reader_version, reader_protocol),
        "plugins/%s/%s/scripts/reader_preflight.py" % (READER, reader_version): "# fixture\n",
        "plugins/%s/%s/src/pyaireader/sidecar.py" % (READER, reader_version): "# fixture\n",
    }
    for name, content in files.items():
        path = wb / name
        path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, bytes):
            path.write_bytes(content)
        else:
            path.write_text(content, encoding="utf-8")
    (wb / "site" / "docs" / "operations").mkdir(parents=True, exist_ok=True)
    (program / "yangmao-ops-shell.exe").write_bytes(b"fixture-shell")
    if host_exe:
        shutil.copyfile(host_exe, wb / "yangmao-ops.exe")
    else:
        (wb / "yangmao-ops.exe").write_bytes(b"fixture-host-not-executed")


def build_data_dir(ws, install_root):
    local = ws / "localappdata"
    data = local / DATA_DIR_NAME
    data.mkdir(parents=True, exist_ok=True)
    (data / "active-version").write_text(OLD_VERSION, encoding="utf-8")
    con = sqlite3.connect(data / "ops.sqlite3")
    con.execute(
        "CREATE TABLE plugins(id TEXT PRIMARY KEY,manifest TEXT NOT NULL,state TEXT NOT NULL,root TEXT,installed_at TEXT,updated_at TEXT)"
    )
    con.execute(
        "INSERT INTO plugins(id,manifest,state,root,installed_at,updated_at) VALUES(?,?,?,?,?,?)",
        (READER, reader_plugin_json(OLD_READER), "disabled", "fixture", "t", "t"),
    )
    con.commit()
    con.close()
    return data


def write_crypto_helper(ws):
    path = ws / "fixture_crypto.ps1"
    path.write_text(
        """[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][ValidateSet('keygen','sign')][string]$Mode,
  [Parameter(Mandatory=$true)][string]$WorkDir,
  [string]$PayloadPath = '',
  [string]$OutPath = ''
)
$ErrorActionPreference = 'Stop'
$oid = [Security.Cryptography.Oid]::new('1.2.840.10045.3.1.7')
function Pad32([byte[]]$b) {
  if ($b.Length -eq 32) { return $b }
  $out = New-Object byte[] 32
  [Array]::Copy($b, 0, $out, 32 - $b.Length, $b.Length)
  return $out
}
if ($Mode -eq 'keygen') {
  $ecdsa = [Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECCurve]::CreateFromOid($oid))
  $p = $ecdsa.ExportParameters($true)
  $x = Pad32 $p.Q.X; $y = Pad32 $p.Q.Y
  $pub = New-Object byte[] 64
  [Array]::Copy($x,0,$pub,0,32); [Array]::Copy($y,0,$pub,32,32)
  [IO.File]::WriteAllText((Join-Path $WorkDir 'pubkey.b64'), [Convert]::ToBase64String($pub))
  $params = [ordered]@{
    d=[Convert]::ToBase64String((Pad32 $p.D))
    x=[Convert]::ToBase64String($x)
    y=[Convert]::ToBase64String($y)
  }
  ($params | ConvertTo-Json -Compress) | Set-Content -LiteralPath (Join-Path $WorkDir 'ecparams.json') -Encoding ascii
  $ecdsa.Dispose()
  exit 0
}
$payload = [IO.File]::ReadAllBytes($PayloadPath)
$sp = Get-Content -LiteralPath (Join-Path $WorkDir 'ecparams.json') -Raw | ConvertFrom-Json
$ecdsa = [Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECCurve]::CreateFromOid($oid))
$ep = [Security.Cryptography.ECParameters]::new()
$ep.Curve = [Security.Cryptography.ECCurve]::CreateFromOid($oid)
$pt = [Security.Cryptography.ECPoint]::new()
$pt.X = [Convert]::FromBase64String($sp.x)
$pt.Y = [Convert]::FromBase64String($sp.y)
$ep.Q = $pt
$ep.D = [Convert]::FromBase64String($sp.d)
$ecdsa.ImportParameters($ep)
$hash = [Security.Cryptography.SHA256]::HashData($payload)
$sig = $ecdsa.SignHash($hash, [Security.Cryptography.DSASignatureFormat]::IeeeP1363FixedFieldConcatenation)
$ecdsa.Dispose()
if ($sig.Length -ne 64) { throw "signature length $($sig.Length)" }
$envelope = [ordered]@{
  payload_base64 = [Convert]::ToBase64String($payload)
  signature_base64 = [Convert]::ToBase64String($sig)
}
($envelope | ConvertTo-Json -Compress) | Set-Content -LiteralPath $OutPath -Encoding ascii
exit 0
""",
        encoding="utf-8",
    )
    return path


def write_fixture_ops(ws):
    path = ws / "fixture_ops.py"
    path.write_text(
        '''#!/usr/bin/env python3
import json, sys
from pathlib import Path

READER = "yangmao.reader.pyaireader"
DATA_DIR_NAME = "YangmaoWorkbenchData"

def reader_plugin_json(version, protocol="yangmao.reader.sidecar.v1"):
    return json.dumps({
        "schema_version": 1, "id": READER, "kind": "required-reader",
        "display_name": "Fixture Reader", "version": version,
        "entry": {"command": "uv", "working_dir": "{plugin_root}", "args": [
            "run", "--project", "{plugin_root}", "python", "-m",
            "pyaireader.sidecar", "--config", "{plugin_data}/reader.json"]},
        "uninstall": {"mode": "disable-only", "preserve_data": True},
        "protocol": {"schema_version": protocol, "health_path": "/reader.health",
                     "read_path": "/reader.read", "stop_path": "/reader.stop"},
    }, separators=(",", ":"))

def workbench_tree(root, version, reader_version, manifest_url, host_exe, reader_protocol="yangmao.reader.sidecar.v1"):
    program = Path(root) / "versions" / version
    wb = program / "workbench"
    files = {
        "bundle.json": json.dumps({"schema_version": 1, "version": version,
            "reader_version": reader_version, "rollback_contract": "workbench-data.v1"}),
        "update.json": json.dumps({"manifest_url": manifest_url}),
        "assets/index.html": "<html>fixture</html>",
        "runtime/python.exe": b"fixture-python",
        "runtime/uv.exe": b"fixture-uv",
        "plugins/%s/%s/plugin.json" % (READER, reader_version): reader_plugin_json(reader_version, reader_protocol),
        "plugins/%s/%s/scripts/reader_preflight.py" % (READER, reader_version): "# fixture\\n",
        "plugins/%s/%s/src/pyaireader/sidecar.py" % (READER, reader_version): "# fixture\\n",
    }
    for name, content in files.items():
        p = wb / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content if isinstance(content, bytes) else content.encode())
    (wb / "site" / "docs" / "operations").mkdir(parents=True, exist_ok=True)
    (program / "yangmao-ops-shell.exe").write_bytes(b"fixture-shell")
    if host_exe:
        (wb / "yangmao-ops.exe").write_bytes(Path(host_exe).read_bytes())
    else:
        (wb / "yangmao-ops.exe").write_bytes(b"fixture-host-not-executed")

def cmd_setup(staged, target, install_root, host_exe, mode):
    if mode == "fail":
        sys.exit(2)
    root = Path(install_root)
    manifest_url = "https://github.com/PigeonAI-Yang/yangmao-ops/releases/latest/download/latest.json"
    if mode == "badjson":
        manifest_url = "https://github.com/PigeonAI-Yang/yangmao-workbench/releases/latest/download/latest.json"
    if mode == "badreader":
        workbench_tree(root, target, "0.1.2", manifest_url, host_exe, "yangmao.reader.sidecar.v2")
    else:
        workbench_tree(root, target, "0.1.1", manifest_url, host_exe)
    sys.exit(0)

def cmd_activate(host, prior, target, data, mode):
    d = Path(data)
    d.mkdir(parents=True, exist_ok=True)
    with open(d / "activation-calls.log", "a", encoding="utf-8") as f:
        f.write("%s|%s|%s\\n" % (host, prior, target))
    if mode == "fail":
        sys.exit(3)
    (d / "active-version").write_text(target, encoding="utf-8")
    (d / "rollback-pair.json").write_text(json.dumps(
        {"prior": prior, "current": target, "schema_sha256": "0" * 64}), encoding="utf-8")
    sys.exit(0)

if __name__ == "__main__":
    op = sys.argv[1]
    if op == "setup":
        cmd_setup(*sys.argv[2:7])
    elif op == "activate":
        cmd_activate(*sys.argv[2:7])
    else:
        sys.exit(64)
''',
        encoding="utf-8",
    )
    return path


def make_package(ws, key_dir, crypto, pwsh, name, version, setup_bytes, repo="ops", notes=""):
    pkgs = ws / "pkgs"
    pkgs.mkdir(parents=True, exist_ok=True)
    setup_path = pkgs / ("%s.bin" % name)
    setup_path.write_bytes(setup_bytes)
    payload = {
        "schema_version": 1,
        "platform": "windows-x64",
        "version": version,
        "setup_url": "https://github.com/PigeonAI-Yang/yangmao-%s/releases/download/v%s/%s"
        % (repo, version, SETUP_NAME),
        "size": len(setup_bytes),
        "sha256": hashlib.sha256(setup_bytes).hexdigest(),
        "notes": notes,
    }
    payload_path = pkgs / ("%s.payload.json" % name)
    payload_path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    manifest_path = pkgs / ("%s.manifest.json" % name)
    subprocess.run(
        [pwsh, "-NoProfile", "-File", str(crypto), "-Mode", "sign",
         "-WorkDir", str(key_dir), "-PayloadPath", str(payload_path), "-OutPath", str(manifest_path)],
        check=True, capture_output=True, timeout=60,
    )
    return setup_path, manifest_path


def patch_script(src, ws, install, data, local, py, ops, host_exe, setup_mode, act_mode):
    text = src.read_text(encoding="utf-8-sig")

    def rep(old, new):
        nonlocal text
        assert old in text, "patch target missing: %r" % old[:70]
        text = text.replace(old, new)

    rep("(Join-Path $env:LOCALAPPDATA 'Programs\\Yangmao\\Workbench')", "'%s'" % install)
    rep("(Join-Path $env:LOCALAPPDATA 'YangmaoWorkbenchData')", "'%s'" % data)
    rep(
        "$ErrorActionPreference = 'Stop'",
        "$ErrorActionPreference = 'Stop'\n$env:LOCALAPPDATA = '%s'" % local,
    )
    rep(
        'if ($sig.Status -ne \'Valid\') { Fail "Authenticode status is $($sig.Status)" }',
        'if ($false) { Fail "Authenticode status is $($sig.Status)" }',
    )
    rep(
        "  $setupProcess = Start-Process -FilePath $stagedSetup -ArgumentList /S -WindowStyle Hidden -PassThru -Wait",
        "  & '%s' -X utf8 '%s' setup \"$stagedSetup\" \"$target\" \"$InstallRoot\" '%s' '%s'"
        % (py, ops, host_exe, setup_mode) + "\n  $setupProcess = [pscustomobject]@{ExitCode=$LASTEXITCODE}",
    )
    if act_mode != "real":
        rep(
            "& $expectedHost activate-installed-migration $activeNow $target",
            "& '%s' -X utf8 '%s' activate \"$expectedHost\" \"$activeNow\" \"$target\" \"$data\" '%s'"
            % (py, ops, act_mode),
        )
    out = ws / "script.ps1"
    out.write_text(text, encoding="utf-8-sig")
    return out


def run_script(pwsh, script, setup, manifest, pubkey, install, data, stage=False, run=False):
    cmd = [
        pwsh, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script),
        "-SetupPath", str(setup), "-ManifestPath", str(manifest), "-PublicKeyPath", str(pubkey),
        "-InstallRoot", str(install), "-DataRoot", str(data),
    ]
    if stage:
        cmd.append("-Stage")
    if run:
        cmd.append("-RunSetup")
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    return proc.returncode, proc.stdout, proc.stderr


class Case:
    def __init__(self, name):
        self.name = name
        self.failures = []

    def check(self, ok, detail=""):
        if not ok:
            self.failures.append(detail or "assertion failed")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default=str(REPO_ROOT))
    ap.add_argument("--workdir", default="")
    ap.add_argument("--pwsh", default=shutil.which("pwsh") or "powershell")
    ap.add_argument("--python", default=sys.executable)
    ap.add_argument("--mode", choices=["stub", "real"], default="stub")
    ap.add_argument("--host-exe", default="")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    repo = Path(args.repo)
    script_src = repo / "desktop-packaging" / "migrate-offline.ps1"
    assert script_src.is_file(), script_src
    py = str(Path(args.python).resolve())
    pwsh = args.pwsh
    real = args.mode == "real"

    ws = Path(args.workdir) if args.workdir else Path(tempfile.mkdtemp(prefix="ym-migrate-fixture-"))
    ws.mkdir(parents=True, exist_ok=True)
    results = []
    try:
        crypto = write_crypto_helper(ws)
        ops = write_fixture_ops(ws)
        key_dir = ws / "keys"
        key_dir.mkdir(exist_ok=True)
        pubkey = key_dir / "pubkey.b64"
        if not pubkey.exists():
            subprocess.run(
                [pwsh, "-NoProfile", "-File", str(crypto), "-Mode", "keygen", "-WorkDir", str(key_dir)],
                check=True, capture_output=True, timeout=60,
            )
        host_exe = args.host_exe or ""

        def new_base(name, setup_mode="normal", act_mode=None):
            base = ws / name
            if base.exists():
                shutil.rmtree(base)
            base.mkdir(parents=True)
            install = base / "install"
            workbench_tree(install, OLD_VERSION, OLD_READER, WB_MANIFEST)
            data = build_data_dir(base, install)
            local = base / "localappdata"
            am = act_mode or ("real" if real else "stub")
            script = patch_script(
                script_src, base, install, data, local, py, ops,
                host_exe if real else "", setup_mode, am,
            )
            return base, install, data, script

        pkgA = make_package(ws, key_dir, crypto, pwsh, "a", NEW_VERSION, b"fixture-setup-A-v1")
        pkgB = make_package(ws, key_dir, crypto, pwsh, "b", NEW_VERSION, b"fixture-setup-B-v2-different")
        pkgOld = make_package(ws, key_dir, crypto, pwsh, "old", OLD_VERSION, b"fixture-setup-old")
        pkgWR = make_package(ws, key_dir, crypto, pwsh, "wr", NEW_VERSION, b"fixture-setup-wr", repo="workbench")
        badsig_manifest = ws / "pkgs" / "badsig.manifest.json"
        env = json.loads(pkgA[1].read_text())
        sig = bytearray(base64.b64decode(env["signature_base64"]))
        sig[0] ^= 1
        env["signature_base64"] = base64.b64encode(bytes(sig)).decode()
        badsig_manifest.write_text(json.dumps(env, separators=(",", ":")))

        # ---------- group 1: staging, conflicts, rejections, happy path ----------
        base, install, data, script = new_base("main")

        def call(setup, manifest, stage=False, run=False):
            return run_script(pwsh, script, setup, manifest, pubkey, install, data, stage, run)

        c = Case("main-flow")
        code, out, err = call(*pkgA, stage=False, run=False)
        c.check(code == 0 and "validation-only" in out + err, "validate-only failed: %s %s" % (out, err))
        c.check(not (data / "updates").exists(), "validation-only staged files")

        code, out, err = call(*pkgA, stage=True)
        c.check(code == 0 and "staged=" in out, "stage failed: %s %s" % (out, err))
        c.check((data / "updates" / NEW_VERSION / "Setup.exe").is_file(), "staged Setup missing")
        c.check((data / "updates" / NEW_VERSION / "release.json").is_file(), "staged manifest missing")

        code, out, err = call(*pkgA, stage=True)
        c.check(code == 0 and "stage-reused=" in out, "stage re-entry failed: %s %s" % (out, err))

        code, out, err = call(*pkgB, stage=True)
        c.check(code != 0 and "staged Setup conflicts" in out + err, "package conflict not rejected: %s %s" % (out, err))

        code, out, err = call(pkgA[0], badsig_manifest, stage=True)
        c.check(code != 0 and "signature rejected" in out + err, "bad signature not rejected: %s %s" % (out, err))

        code, out, err = call(*pkgOld, stage=True)
        c.check(code != 0 and "not newer than installed" in out + err, "older package not rejected: %s %s" % (out, err))

        code, out, err = call(*pkgWR, stage=True)
        c.check(code != 0 and "private Workbench release asset" in out + err, "wrong-repo asset not rejected: %s %s" % (out, err))

        code, out, err = call(*pkgA, stage=False, run=True)
        c.check(code != 0 and "-RunSetup requires -Stage" in out + err, "RunSetup without Stage not rejected: %s %s" % (out, err))

        other = base / "other"
        workbench_tree(other, OLD_VERSION, OLD_READER, WB_MANIFEST)
        code, out, err = run_script(
            pwsh, script, *pkgA, pubkey, other, data, stage=True, run=True,
        )
        c.check(code != 0 and "default program directory" in out + err, "non-default install root not rejected: %s %s" % (out, err))

        code, out, err = call(*pkgA, stage=True, run=True)
        c.check(code == 0 and "installed=%s" % NEW_VERSION in out, "happy path failed: %s %s" % (out, err))
        active = (data / "active-version").read_text().strip()
        c.check(active == NEW_VERSION, "active-version readback = %r" % active)
        if real:
            pair = json.loads((data / "rollback-pair.json").read_text())
            c.check(pair.get("prior") == OLD_VERSION and pair.get("current") == NEW_VERSION,
                    "rollback-pair mismatch: %s" % pair)
            c.check(len(pair.get("schema_sha256", "")) == 64, "schema hash missing")
        else:
            log = (data / "activation-calls.log").read_text().strip().splitlines()
            c.check(len(log) == 1, "activation calls = %r" % log)
            parts = log[0].split("|")
            c.check(len(parts) == 3 and parts[1] == OLD_VERSION and parts[2] == NEW_VERSION
                    and parts[0].replace("/", "\\").endswith("versions\\%s\\workbench\\yangmao-ops.exe" % NEW_VERSION),
                    "activation argv = %r" % log)
        c.check((install / "versions" / OLD_VERSION / "workbench" / "bundle.json").is_file(),
                "old version tree damaged")

        code, out, err = call(*pkgA, stage=True, run=True)
        c.check(code != 0 and "not newer than installed" in out + err,
                "re-run after activation not rejected: %s %s" % (out, err))
        results.append((c.name, c.failures))

        # ---------- group 2: Setup failure ----------
        base2, install2, data2, script2 = new_base("fail_setup", setup_mode="fail")
        c = Case("setup-failure")
        code, out, err = run_script(pwsh, script2, *pkgA, pubkey, install2, data2, stage=True, run=True)
        c.check(code != 0 and "trusted Setup failed with exit 2" in out + err,
                "setup failure not reported: %s %s" % (out, err))
        c.check((data2 / "active-version").read_text().strip() == OLD_VERSION, "marker moved after setup failure")
        results.append((c.name, c.failures))

        # ---------- group 3: activation failure (stub mode) ----------
        if not real:
            base3, install3, data3, script3 = new_base("fail_act", act_mode="fail")
            c = Case("activation-failure")
            code, out, err = run_script(pwsh, script3, *pkgA, pubkey, install3, data3, stage=True, run=True)
            c.check(code != 0 and "activation failed with exit 3" in out + err,
                    "activation failure not reported: %s %s" % (out, err))
            c.check((data3 / "active-version").read_text().strip() == OLD_VERSION, "marker moved after activation failure")
            code, out, err = run_script(pwsh, script3, *pkgA, pubkey, install3, data3, stage=True, run=True)
            c.check(code != 0 and "target installation already exists" in out + err,
                    "installed dir overwrite not rejected: %s %s" % (out, err))
            results.append((c.name, c.failures))

        # ---------- group 4: wrong update source in new host ----------
        base4, install4, data4, script4 = new_base("badjson", setup_mode="badjson")
        c = Case("wrong-update-source")
        code, out, err = run_script(pwsh, script4, *pkgA, pubkey, install4, data4, stage=True, run=True)
        c.check(code != 0 and "private Workbench release manifest" in out + err,
                "wrong update source not rejected: %s %s" % (out, err))
        c.check((data4 / "active-version").read_text().strip() == OLD_VERSION, "marker moved after source rejection")
        results.append((c.name, c.failures))

        # ---------- group 5: incompatible bundled reader (real host only) ----------
        if real:
            base5, install5, data5, script5 = new_base("badreader", setup_mode="badreader")
            c = Case("incompatible-reader")
            code, out, err = run_script(pwsh, script5, *pkgA, pubkey, install5, data5, stage=True, run=True)
            c.check(code != 0 and "activation failed" in out + err,
                    "reader rejection not reported: %s %s" % (out, err))
            c.check((data5 / "active-version").read_text().strip() == OLD_VERSION, "marker moved after reader rejection")
            results.append((c.name, c.failures))

        failed = [(n, f) for n, f in results if f]
        for name, failures in results:
            status = "FAIL" if failures else "PASS"
            print("%s %s" % (status, name))
            for f in failures:
                print("    - %s" % f)
        if failed:
            return 1
        print("all fixture cases passed (mode=%s)" % ("real-host" if real else "stub"))
        return 0
    finally:
        if not args.keep and not args.workdir:
            shutil.rmtree(ws, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
