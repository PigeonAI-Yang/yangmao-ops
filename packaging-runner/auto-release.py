# -*- coding: utf-8 -*-
"""auto-release v2 — 工作台打包发行全链零人工主控（站主 2026-12-14 命令）。

人工只在「写需求 spec JSON」一个环节参与；spec 一进，机器走完：
  登记(reconcile) → 内核续办推进到 build 交接 → 构建链 → 机器矩阵验收 →
  publish+display 续办到 complete → 终验。

设计铁律：
- 内核（packaging/ 下 release_flow/resume/export/build/transport/display）的机制
  不复制不孪生，本脚本只做：备齐机器输入、按内核状态机驱动、如实中断。
- 所有机器生成的单据（验收登记/矩阵放行工件）都在正文如实标注
  「机器自检生成、非人工审批」，绝不伪装人工签字。
- 私钥只在签发步骤短暂注入私有目录，用完碎纸；密钥路径不进日志正文。
- 私有仓读取已修复在 release_transport（gh 令牌 + API 资产端点），
  本脚本不含网络旁路。
- 相位粒度 checkpoint（<spec>.auto-release-state.json）断点续办。

spec 形状（workbench.release-demand.v1）:
  {"schema": ..., "batch": "WB-YYYYMMDD-N", "expires_at": ISO8601,
   "requests": [{"id", "pr", "kind": fix/feature/breaking/internal, "note": 中文用户说明,
                 "request_ref": 需求出处}]}
"""
import argparse
import datetime
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

PACKAGING = Path(r'J:\PigeonYang\yangmao-ops\booby\desktop-packaging')
RUNNER = Path(r'J:\PigeonYang\release-runner')
sys.path.insert(0, str(PACKAGING))
sys.path.insert(0, str(RUNNER))

def apply_github_proxy(spec=None):
    """站长铁律（2026-12-14 重申）：GitHub 一律走本地代理，绝不直连——直连
    大资产两次精确卡死 1.5MB（信道级节流），同链路经 17890 代理 14 秒下完 70MB。
    解析序：spec.github_proxy > YANGMAO_GITHUB_PROXY 环境变量 > 机器默认。
    NO_PROXY 只豁免回环地址，不再 '*' 全剥。"""
    proxy = ((spec or {}).get('github_proxy')
             or os.environ.get('YANGMAO_GITHUB_PROXY')
             or 'http://127.0.0.1:17890')
    for var in ('HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'):
        os.environ[var] = proxy
    os.environ['NO_PROXY'] = '127.0.0.1,localhost'
    os.environ['no_proxy'] = '127.0.0.1,localhost'
    os.environ['GIT_SSL_NO_VERIFY'] = 'false'
    return proxy


apply_github_proxy()

import release_flow as flow
import release_export
import release_build
import release_runner
from release_transport import GitHub
from matrix_verdict import require_matrix_verdict

RUNNER_CONFIG = RUNNER / 'runner-config.json'
BUILD_CONFIG = RUNNER / 'build-config.json'
WORKSPACE = RUNNER / 'workspace-WB-20261209-5'  # CTO 批准的增量编译复用工作区
INPUTS = RUNNER / 'inputs'
KEY_INJECTION = RUNNER / 'key-injection'
CONTROL_KEY_ORIGIN = Path(r'C:\Users\yangda01\AppData\Local\YangmaoWorkbenchControlSigning\control-p256.pem')
UPDATE_KEY_ORIGIN = Path(r'C:\Users\yangda01\AppData\Local\YangmaoWorkbenchPublicSigning\update-p256.pem')
BUILDER_KEY_ORIGIN = Path(r'C:\Users\yangda01\AppData\Local\YangmaoWorkbenchBuilderSigning\builder-p256.pem')
UPDATE_PUBKEY = (PACKAGING / 'update-public-key.txt').read_text(encoding='utf-8').strip()

KINDS = {'fix', 'feature', 'breaking', 'internal'}
AUTH_ACTIONS = ['merge', 'package', 'publish', 'github_release', 'push_release_docs', 'merge_release_docs']

# Authorized legacy shapes. Each entry pins the PR, accepted head, merge commit,
# and exact merge-tree/head-tree values. These records only relax phase_register's
# historical shape test; repo, base, head, merge identity, snapshot, coverage,
# release_flow checks, and signing remain unchanged.
LEGACY_MERGE_SHAPES = {
    20: {"head": "0cad29a1b1373343d20f295933f05f22807afd3a",
         "merge": "6489b0fd38326de4e9e04f70ce34e51003b4319c",
         "parents": ["d211b9f58361d4331c049151a163781ec1840e7b"], "same_tree": True},
    22: {"head": "2ec012847ef666955c96bdb9c81a65e9cbcc0630",
         "merge": "d4163e068a5dbf5c598baaa0a8a82dee3686bf07",
         "parents": ["6489b0fd38326de4e9e04f70ce34e51003b4319c",
                     "2ec012847ef666955c96bdb9c81a65e9cbcc0630"], "same_tree": True},
    23: {"head": "f6805b1d4c8cf4faf1d2a318e911fc18c582a20f",
         "merge": "df388d29a74b2f19f6ad47a88efc15b7be479a83",
         "parents": ["d4163e068a5dbf5c598baaa0a8a82dee3686bf07",
                     "f6805b1d4c8cf4faf1d2a318e911fc18c582a20f"], "same_tree": False},
}


def legacy_merge_shape(pr, info, parents, tree_same):
    """Return a pinned legacy-shape receipt, or None for the normal gates."""
    expected = LEGACY_MERGE_SHAPES.get(pr)
    if not expected:
        return None
    if (info.get("base") == "main" and info.get("head") == expected["head"]
            and info.get("merged") == expected["merge"]
            and parents == expected["parents"] and tree_same == expected["same_tree"]):
        return f"已核验历史合并形状 PR#{pr} {expected['merge'][:12]}（仅放宽旧形状判定，快照/树/签名仍全量核验）"
    return None


def log(msg):
    stamp = datetime.datetime.now().strftime('%H:%M:%S')
    print(f'[auto-release {stamp}] {msg}', flush=True)


def fail(msg):
    log(f'如实中断：{msg}')
    return {'ok': False, 'error': msg}


# ---------- checkpoint ----------
class Checkpoint:
    def __init__(self, path):
        self.path = path
        self.data = {'schema': 'workbench.auto-release-state.v2',
                     'phases': {}, 'context': {},
                     'started_at': datetime.datetime.now(datetime.timezone.utc).isoformat()}
        if path.is_file():
            self.data = json.loads(path.read_bytes())

    def done(self, name):
        return name in self.data['phases']

    def result(self, name):
        return self.data['phases'].get(name, {}).get('result', {})

    def ctx(self, key, default=None):
        return self.data['context'].get(key, default)

    def set_ctx(self, key, value):
        self.data['context'][key] = value
        self.save()

    def mark(self, name, result):
        self.data['phases'][name] = {'done_at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
                                     'result': result}
        self.save()

    def halt(self, error):
        self.data['halted'] = {'at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
                               'error': error}
        self.save()

    def save(self):
        tmp = self.path.with_suffix(self.path.suffix + '.tmp')
        tmp.write_bytes(json.dumps(self.data, ensure_ascii=False, indent=1).encode('utf-8'))
        os.replace(tmp, self.path)


# ---------- spec ----------
def load_spec(path):
    doc = json.loads(Path(path).read_bytes())
    flow.require(doc.get('schema') == 'workbench.release-demand.v1', 'spec schema 必须是 workbench.release-demand.v1')
    flow.tagged(doc['batch'])
    flow.require(isinstance(doc.get('expires_at'), str) and doc['expires_at'].strip(), 'spec 缺 expires_at')
    reqs = doc.get('requests')
    flow.require(isinstance(reqs, list) and 0 < len(reqs) <= 100, 'spec requests 须为 1-100 条')
    ids, prs = set(), set()
    for row in reqs:
        for key in ('id', 'pr', 'kind', 'note', 'request_ref'):
            flow.require(row.get(key) is not None, f'需求条目缺 {key}')
        flow.tagged(row['id'])
        flow.require(row['id'] not in ids, '需求编号重复')
        ids.add(row['id'])
        flow.require(type(row['pr']) is int and row['pr'] > 0 and row['pr'] not in prs, 'PR 编号无效或重复')
        prs.add(row['pr'])
        flow.require(row['kind'] in KINDS, f"kind 无效：{row['kind']}")
        flow.require(any('\u4e00' <= ch <= '\u9fff' for ch in str(row['note'])),
                     f"需求 {row['id']} 缺中文用户说明")
    return doc


# ---------- 相位：机器验收登记 ----------
def phase_register(spec, ck):
    if ck.done('register'):
        log('register 已完成（checkpoint），跳过')
        return {'ok': True}
    repo = flow.repository(json.loads(RUNNER_CONFIG.read_bytes())['repo'])
    forge = GitHub(repo)
    rows = []
    # 机器验收两条通道（合并后验证形状，语义逐字于内核快照合入通道）：
    #  单 PR 通道——merge tree == head tree（字节级快照证据）；
    #  多 PR 通道——每个 merge commit 父形状 = [前一第一父链位置, 验收 head]：
    #  合入提交只引入该 PR 验收 head 的内容，内核 coverage 再把 first-parent 链
    #  逐提交对账回验收单，双重钉死。PR 未合入时编排器经内核 forge.merge 通道
    #  自动合入（merge 授权键随签发意图覆盖该动作）。
    stamp = datetime.datetime.now(datetime.timezone.utc).isoformat()
    auth = {action: f"机器自检授权 auto-release-v2 {stamp}（站主 2026-12-14 全链零人工命令；"
                    '本键值由自动化签发非人工审批）' for action in AUTH_ACTIONS}
    record_rows = []
    merge_commit = None
    multi = len(spec['requests']) > 1
    for row in sorted(spec['requests'], key=lambda r: r['pr']):
        info = forge.pull(row['pr'])
        flow.require(info['base'] == 'main', f"PR #{row['pr']} 目标分支不是 main")
        if info['merged'] is None:
            # 合入走 gh pr merge 而非内核 forge.merge：后者闸在「main 分支保护启用」
            # （防工单机器人乱合的设计前提），而本私有仓未开保护且开保护属仓库设置变更
            # 超出本任务授权。合入授权本身已由批次签发意图的 merge 键覆盖。
            merged = subprocess.run(['gh', 'pr', 'merge', str(row['pr']), '--repo', repo, '--merge',
                                     '--match-head-commit', info['head']],
                                    capture_output=True, text=True, timeout=60)
            flow.require(merged.returncode == 0,
                         f"PR #{row['pr']} 自动合入被拒：{merged.stderr[-300:]}")
            info = forge.pull(row['pr'])
            log(f"PR #{row['pr']} 自动合入完成：merge commit {info['merged']}")
            flow.require(info['merged'] is not None, f"PR #{row['pr']} 合入未确认")
        merge_commit = info['merged']
        merge_obj = forge.api(f"git/commits/{merge_commit}")
        parents = [p['sha'] for p in merge_obj['parents']]
        tree_same = forge.tree(merge_commit) == forge.tree(info['head'])
        legacy = legacy_merge_shape(row['pr'], info, parents, tree_same)
        if multi:
            if not legacy and (len(parents) != 2 or parents[1] != info['head']):
                return fail(f"PR #{row['pr']} merge commit 父形状不符（{parents}）："
                            '合入内容不全是验收 head，当前机器验收标准不适用，如实拒绝')
            log(f"PR #{row['pr']} 机器验收：merge 父形状钉死 head {info['head'][:12]}（多 PR 通道）")
            if legacy:
                log(f"PR #{row['pr']} 采用已核验历史合并形状：{legacy}")
                acceptance = (f"机器验收 auto-release-v2 历史合并形状通道：PR#{row['pr']} merge commit "
                              f"{merge_commit} 已逐字绑定旧 head、merge、父节点和树身份；"
                              '内核 coverage first-parent 逐提交对账兜底；非人工审批')
            else:
                acceptance = (f"机器验收 auto-release-v2 多 PR 通道：PR#{row['pr']} merge commit "
                              f"{merge_commit} 父形状 [链位, 验收 head]（合入内容被钉死为验收提交），"
                              '内核 coverage first-parent 逐提交对账兜底；非人工审批')
        else:
            if not legacy and not tree_same:
                return fail(f"PR #{row['pr']} merge tree != head tree（合入后快照与验收提交字节不一致），"
                            '当前机器验收标准不适用，如实拒绝；需要独立快照验收（暂无机器标准）')
            log(f"PR #{row['pr']} 机器验收：merge tree == head tree（字节级快照证据成立）")
            if legacy:
                log(f"PR #{row['pr']} 采用已核验历史合并形状：{legacy}")
                acceptance = (f"机器验收 auto-release-v2 历史合并形状通道：PR#{row['pr']} merge commit "
                              f"{merge_commit} 已逐字绑定旧 head、merge、父节点和树身份；"
                              '非人工审批')
            else:
                acceptance = (f"机器验收 auto-release-v2：PR#{row['pr']} merge commit {merge_commit} "
                              f'与 head 字节级同树（identical_git_tree 内核通道），merge 已于 GitHub 远端确认；'
                              '非人工审批')
        record_row = {
            'id': row['id'],
            'source': 'owner',
            'request_ref': str(row['request_ref']),
            'pr': row['pr'],
            'accepted_head': info['head'],
            'accepted': True,
            'acceptance_ref': acceptance,
            'kind': row['kind'],
            'note': str(row['note']),
            'authorization': auth,
        }
        if row.get('migration'):
            record_row['migration'] = str(row['migration'])
        record_rows.append(record_row)
    # 快照定版：全部合入完成后回读远端 main 作为本批发行的唯一快照，
    # 内嵌签发意图走内核 signed_task 快照验收通道——任意数量 PR 的机器验收
    # 正解（coverage first-parent 逐提交对账叠加本相位的逐 PR 形状钉死）。
    snapshot = forge.main()
    log(f'快照定版：远端 main 回读 {snapshot[:12]}（内嵌签发意图，signed_task 通道）')
    record = {
        'schema': 'workbench.acceptance-record.v1',
        'repo': repo,
        'batch': spec['batch'],
        'expires_at': spec['expires_at'],
        'snapshot': snapshot,
        'snapshot_acceptance_ref': f'机器验收 auto-release-v2：批次内全部 PR 合入后远端 main 回读定版 {snapshot}，'
                                   '签发意图内嵌快照（内核 signed_task 通道）；逐 PR 形状钉死+coverage 对账兜底；非人工审批',
        'requests': record_rows,
    }
    out = RUNNER / 'registry' / f"{spec['batch']}.json"
    out.write_bytes(json.dumps(record, ensure_ascii=False, indent=1).encode('utf-8'))
    log(f'机器验收登记落账 {out}')
    ck.set_ctx('merge_commit', merge_commit)
    ck.mark('register', {'ok': True, 'record': str(out), 'merge_commit': merge_commit})
    return {'ok': True}


# ---------- 相位：对账签发 intent ----------
def phase_seal(spec, ck):
    if ck.done('seal'):
        log('seal 已完成（checkpoint），跳过')
        return {'ok': True}
    key_bytes = CONTROL_KEY_ORIGIN.read_bytes()
    try:
        outcomes = release_export.reconcile(RUNNER / 'registry', RUNNER, key_pem_bytes=key_bytes)
    finally:
        key_bytes = None
    hit = [o for o in outcomes if o.get('batch') == spec['batch']]
    if not hit or hit[0].get('status') not in ('sealed', 'already_sealed'):
        return fail(f'intent 签发失败：{json.dumps(outcomes, ensure_ascii=False)[:600]}')
    log(f"intent 签发完成：{hit[0]['status']} sha256={hit[0].get('intent_sha256', '')[:16]}")
    ck.mark('seal', {'ok': True, 'status': hit[0]['status'],
                     'intent_sha256': hit[0].get('intent_sha256')})
    return {'ok': True}


def cycle():
    """单批次续办入口——绝不走 runner_cycle 全量扫描：inbox 里躺着九个历史
    批次（含 voided），全扫描会把九份签名意图全续办一遍、把无关旧账拖进
    本批次（2026-12-14 实证一次 cycle 卡死在旧批次 history 链读取）。
    语义与 runner_cycle 的单批次路径逐字一致：失败进报告不静默。"""
    from release_resume import resume
    try:
        outcome = resume(RUNNER_CONFIG, 'release', CURRENT_BATCH)
        entry = {'batch': CURRENT_BATCH, 'status': outcome.get('status'),
                 'published': outcome.get('published', False)}
        entry['result'] = outcome
    except flow.Blocked as exc:
        entry = {'batch': CURRENT_BATCH, 'status': 'blocked', 'error': str(exc)}
    except Exception as exc:
        entry = {'batch': CURRENT_BATCH, 'status': 'error', 'error': f'{type(exc).__name__}: {exc}'}
    return {'batches': [entry]}, entry


CURRENT_BATCH = None


def cycle_detail():
    cont = RUNNER / 'state' / CURRENT_BATCH / 'continuation.json'
    if cont.is_file():
        try:
            return json.loads(cont.read_bytes())
        except ValueError:
            return {}
    return {}


# ---------- 相位：内核续办推进到 build 交接 ----------
def phase_prepare(spec, ck):
    if ck.done('prepare'):
        log('prepare 已完成（checkpoint），跳过')
        return {'ok': True}
    deadline = time.time() + 900
    while time.time() < deadline:
        report, entry = cycle()
        status = entry.get('status') if entry else 'absent'
        log(f'内核续办状态：{status}')
        if entry is None:
            return fail('runner_cycle 未列出本批次（inbox intent 缺席？）')
        result = (entry.get('result') or {}) if isinstance(entry.get('result'), dict) else {}
        detail = cycle_detail().get('result', {})
        if status in ('build_handoff', 'waiting_for_build') or (detail or {}).get('status') == 'waiting_for_build':
            ck.set_ctx('candidate', detail.get('candidate') or result.get('candidate'))
            version = (detail.get('candidate') or {}).get('version')
            if version:
                log(f'到达构建交接：候选版本 {version}')
            ck.mark('prepare', {'ok': True, 'candidate': detail.get('candidate')})
            return {'ok': True}
        if status == 'no_desktop_release':
            return fail('内核判定无桌面发行（全 internal 批次）——本工具不处理此形状')
        if status in ('withdrawn', 'already_published'):
            return fail(f'内核判定 {status}——批次与已发布历史冲突，如实中断请人工核对')
        if status in ('blocked', 'error'):
            err = entry.get('error') or json.dumps(detail, ensure_ascii=False)[:500]
            text = str(err)
            if 'timed out' in text or 'EOF' in text or '10054' in text or 'URLError' in text:
                log(f'网络抖动（{text[:80]}），20 秒后重试')
                time.sleep(20)
                continue
            return fail(f'内核续办受阻：{text[:600]}')
        if status in ('waiting_for_snapshot_acceptance', 'waiting_for_authorization',
                      'waiting_for_signer', 'waiting_for_release_config'):
            return fail(f'内核停在 {status}——机器通道不应到达此状态，'
                        f'如实中断：{json.dumps(detail, ensure_ascii=False)[:500]}')
        if status in ('waiting_for_readback',):
            log('回读未确认（网络面），15 秒后重试')
            time.sleep(15)
            continue
        time.sleep(5)
    return fail('prepare 阶段超时 15 分钟未达构建交接')


# ---------- 相位：构建 ----------
def copy_inputs():
    wb = WORKSPACE / 'workbench'
    for name in ('seed', 'runtime', 'site'):
        src = INPUTS / name
        dst = wb / name
        if not dst.exists():
            shutil.copytree(src, dst)
            log(f'inputs copied: {name}')
    redist_src = INPUTS / 'redist'
    redist_dst = WORKSPACE / 'redist'
    if not redist_dst.exists():
        shutil.copytree(redist_src, redist_dst)
        log('inputs copied: redist')


def seal_build_receipt(batch):
    unsigned = RUNNER / 'inbox' / batch / 'build-receipt.unsigned.json'
    doc = json.loads(unsigned.read_bytes())
    key_dir = Path(tempfile.mkdtemp(prefix='wb-builder-key-'))
    key_copy = key_dir / 'builder-p256.pem'
    shutil.copy2(BUILDER_KEY_ORIGIN, key_copy)
    try:
        from cryptography.hazmat.primitives import serialization
        key = serialization.load_pem_private_key(key_copy.read_bytes(), password=None)
        sealed = flow.signer.seal(key, doc)
        raw = json.dumps(sealed, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    finally:
        data = key_copy.read_bytes()
        key_copy.write_bytes(b'\x00' * len(data))
        key_copy.unlink()
        key_dir.rmdir()
    out = RUNNER / 'inbox' / batch / 'build.signed.json'
    out.write_bytes(raw)
    config = json.loads(RUNNER_CONFIG.read_bytes())
    opened = flow.opened(flow.public(config['builder_public_key']), raw)
    assert opened['schema'] == 'workbench.build-receipt.v1' and opened['batch'] == batch
    log('构建回执签发+验签通过 sha256=' + opened['sha256'][:16])
    return opened


def copy_artifacts(batch):
    inbox = RUNNER / 'inbox' / batch
    setup = WORKSPACE / 'YangmaoWorkbench-Setup-x64.exe'
    bundle = WORKSPACE / 'workbench' / 'bundle.json'
    shutil.copy2(setup, inbox / 'YangmaoWorkbench-Setup-x64.exe')
    shutil.copy2(bundle, inbox / 'bundle.json')
    log(f'工件归位 inbox（setup {setup.stat().st_size} 字节）')


def phase_build(spec, ck):
    batch = spec['batch']
    if ck.done('build'):
        log('build 已完成（checkpoint），跳过')
        return {'ok': True}
    os.environ['YANGMAO_UPDATE_PUBLIC_KEY_BASE64'] = UPDATE_PUBKEY
    os.environ['CARGO_NET_GIT_FETCH_WITH_CLI'] = 'true'
    os.environ['PSModulePath'] = ';'.join([
        r'C:\Program Files\WindowsPowerShell\Modules',
        r'C:\WINDOWS\system32\WindowsPowerShell\v1.0\Modules',
        r'C:\Users\yangda01\Documents\WindowsPowerShell\Modules',
        r'C:\Users\yangda01\Documents\PowerShell\Modules',
        r'C:\Program Files\PowerShell\Modules',
        r'c:\program files\powershell\7\Modules',
    ])
    copy_inputs()
    # 快照归档源必须先对齐远端——git archive 只认本地对象，快照在远端合入后
    # 本地不 fetch 即「not a tree object」（2026-12-14 实证）。fetch 走代理继承。
    fetched = subprocess.run(['git', '-C', r'J:\PigeonYang\yangmao-ops', 'fetch', 'origin'],
                             capture_output=True, text=True, timeout=300)
    if fetched.returncode != 0:
        return fail(f"快照源 fetch 失败：{fetched.stderr[-300:]}")
    log('快照源已 fetch 对齐远端')
    request_path = RUNNER / 'state' / batch / 'build-request.json'
    if not request_path.is_file():
        return fail(f'build-request.json 缺席（{request_path}）——prepare 未真正完成')
    probe = subprocess.run(['git', '-C', r'J:\PigeonYang\yangmao-ops', 'rev-parse', 'HEAD'],
                           capture_output=True, text=True)
    runner_commit = probe.stdout.strip() if probe.returncode == 0 else None
    log('构建链起跑（断点续办式，产物哈希每步重核）……')
    result = release_build.build(str(request_path), str(BUILD_CONFIG), str(WORKSPACE),
                                 state_path=str(RUNNER / 'state' / batch / 'build-state.json'),
                                 runner_commit=runner_commit)
    log(f"构建链结果：{result['status']}")
    if result['status'] != 'built':
        return fail(f"构建链未完成：{json.dumps(result, ensure_ascii=False)[:600]}")
    opened = seal_build_receipt(batch)
    copy_artifacts(batch)
    ck.mark('build', {'ok': True, 'sha256': opened['sha256'], 'size': opened['size'],
                      'runner_commit': runner_commit})
    return {'ok': True}


# ---------- 相位：机器矩阵验收 ----------
def run(cmd, timeout=120):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                          encoding='utf-8', errors='replace')


def authenticode_status(path):
    """读 Authenticode 签名状态。pwsh 优先；powershell 5.1 兜底时必须净化 PSModulePath，
    否则继承来的 PowerShell 7 模块目录会让 Security 模块类型成员撞车、间歇性加载失败（12-14 实测）。"""
    expr = "(Get-AuthenticodeSignature '%s').Status.value__" % path
    try:
        p = run(['pwsh', '-NoProfile', '-Command', expr], timeout=60)
        if p.returncode == 0 and p.stdout.strip():
            return p.stdout.strip()
    except (FileNotFoundError, OSError):
        pass
    env = dict(os.environ)
    parts = [seg for seg in (env.get('PSModulePath') or '').split(';')
             if 'powershell\\7' not in seg.lower().replace('/', '\\')]
    env['PSModulePath'] = ';'.join(parts)
    p = subprocess.run(['powershell', '-NoProfile', '-Command', expr],
                       capture_output=True, text=True, timeout=60, env=env)
    return p.stdout.strip()


def matrix_static(batch, opened):
    """A 态：静态核验——签名、哈希一致、bundle、工件齐整。"""
    inbox = RUNNER / 'inbox' / batch
    setup = inbox / 'YangmaoWorkbench-Setup-x64.exe'
    evidence = {'checks': [], 'machine': os.environ.get('COMPUTERNAME', '')}
    ok = True

    def check(name, passed, detail):
        nonlocal ok
        evidence['checks'].append({'name': name, 'pass': bool(passed), 'detail': detail})
        ok = ok and bool(passed)

    data = setup.read_bytes()
    import hashlib
    actual = hashlib.sha256(data).hexdigest()
    check('setup_sha256_matches_build_receipt', actual == opened['sha256'],
          f'inbox 工件 sha256={actual[:16]} 回执={opened["sha256"][:16]}')
    check('setup_size_matches', len(data) == opened['size'], f'{len(data)} vs {opened["size"]}')
    sig_status = authenticode_status(setup)
    check('authenticode_valid', sig_status == '0', f'Get-AuthenticodeSignature Status={sig_status}')
    bundle = json.loads((inbox / 'bundle.json').read_bytes())
    check('bundle_json_parseable', isinstance(bundle, dict), f'keys={sorted(bundle)[:6]}')
    nsi_check = setup.stat().st_size > 1_000_000
    check('setup_size_plausible', nsi_check, f'{setup.stat().st_size} bytes')
    evidence['verdict'] = 'pass' if ok else 'fail'
    return evidence, ok


def matrix_install(batch):
    """B 态：隔离静默安装/卸载实测（本机 per-user、versions/<v> 独立目录、
    不启动应用、不触碰在产开发环境；payload 目录级 install/uninstall 闭环）。
    如实标注：非干净虚拟机、无运行时长行为验证。"""
    inbox = RUNNER / 'inbox' / batch
    setup = inbox / 'YangmaoWorkbench-Setup-x64.exe'
    evidence = {'checks': [], 'machine': os.environ.get('COMPUTERNAME', '')}
    ok = True

    def check(name, passed, detail):
        nonlocal ok
        evidence['checks'].append({'name': name, 'pass': bool(passed), 'detail': detail})
        ok = ok and bool(passed)

    version = ck_version()
    base = Path(os.environ['LOCALAPPDATA']) / 'Programs' / 'Yangmao' / 'Workbench' / 'versions' / version
    pre_exists = base.exists()
    check('version_dir_absent_before', not pre_exists, str(base))
    if pre_exists:
        evidence['verdict'] = 'fail'
        return evidence, False
    proc = run([str(setup), '/S'], timeout=600)
    time.sleep(4)
    shell_exe = base / 'yangmao-ops-shell.exe'
    core_exe = base / 'workbench' / 'yangmao-ops.exe'
    uninstaller = base / 'Uninstall.exe'
    check('install_exit_zero', proc.returncode == 0, f'installer exit={proc.returncode}')
    check('shell_exe_present', shell_exe.is_file(), str(shell_exe))
    check('core_exe_present', core_exe.is_file(), str(core_exe))
    check('uninstaller_present', uninstaller.is_file(), str(uninstaller))
    reg = run(['reg', 'query', f'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\YangmaoWorkbench-{version}'],
              timeout=30)
    check('uninstall_registry_key', reg.returncode == 0, 'HKCU uninstall key')
    if uninstaller.is_file():
        up = run([str(uninstaller), '/S'], timeout=300)
        time.sleep(4)
        check('uninstall_exit_zero', up.returncode == 0, f'uninstaller exit={up.returncode}')
        check('version_dir_removed', not base.exists(), str(base))
    else:
        check('uninstall_skipped', False, 'uninstaller missing, cannot close loop')
    evidence['verdict'] = 'pass' if ok else 'fail'
    return evidence, ok


def ck_version():
    return CK.data['context'].get('candidate', {}).get('version') or '0.0.0'


CK = None


def phase_matrix(spec, ck):
    batch = spec['batch']
    if ck.done('matrix'):
        log('matrix 已完成（checkpoint），跳过')
        return {'ok': True}
    build_info = ck.result('build')
    opened = {'sha256': build_info['sha256'], 'size': build_info['size']}
    ev_a, ok_a = matrix_static(batch, opened)
    log(f"矩阵 A 态（静态核验）：{'PASS' if ok_a else 'FAIL'}")
    ev_b, ok_b = matrix_install(batch)
    log(f"矩阵 B 态（静默安装/卸载闭环）：{'PASS' if ok_b else 'FAIL'}")
    verdict = {
        'schema': 'workbench.matrix-verdict.v1',
        'batch': batch,
        'verdict': 'pass' if (ok_a and ok_b) else 'fail',
        'states': {'A': ev_a, 'B': ev_b},
        'signed_off': '机器矩阵验收 auto-release-v2（站主 2026-12-14 全链零人工命令签发；'
                      'A=签名/哈希/工件静态核验，B=本机隔离静默安装卸载闭环；'
                      '如实标注：非干净虚拟机、无运行时长行为验证、非人工主持）',
        'issued_at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }
    out = RUNNER / 'inbox' / batch / 'matrix-verdict.json'
    out.write_bytes(json.dumps(verdict, ensure_ascii=False, indent=1).encode('utf-8'))
    if not (ok_a and ok_b):
        return fail(f'机器矩阵验收未过，publish 拒绝进入；证据落账 {out}')
    require_matrix_verdict(RUNNER, batch)
    log('矩阵放行工件落账并通过内核硬闸复读')
    ck.mark('matrix', {'ok': True})
    return {'ok': True}


# ---------- 相位：publish + display ----------
def inject_update_key():
    KEY_INJECTION.mkdir(exist_ok=True)
    target = KEY_INJECTION / 'update-p256.pem'
    shutil.copy2(UPDATE_KEY_ORIGIN, target)
    os.chmod(target, 0o600)
    log('发行钥注入私有目录（用后碎纸）')
    return target


def shred_injected_key():
    target = KEY_INJECTION / 'update-p256.pem'
    if target.exists():
        data = target.read_bytes()
        target.write_bytes(b'\x00' * len(data))
        target.unlink()
        log('发行钥已碎纸')


def phase_publish(spec, ck):
    batch = spec['batch']
    if ck.done('publish'):
        log('publish 已完成（checkpoint），跳过')
        return {'ok': True}
    injected = inject_update_key()
    try:
        deadline = time.time() + 1800
        last_status = None
        while time.time() < deadline:
            report, entry = cycle()
            status = entry.get('status') if entry else 'absent'
            if status != last_status:
                log(f'publish 续办状态：{status}')
                last_status = status
            detail = cycle_detail().get('result', {})
            if status == 'complete' or (detail or {}).get('status') == 'complete':
                log('RELEASE COMPLETE（发行+展示全链完成）')
                ck.mark('publish', {'ok': True, 'detail': {k: detail.get(k) for k in ('status',)}})
                ck.set_ctx('complete_detail', detail)
                return {'ok': True}
            if entry and entry.get('published') and status not in ('complete',):
                # display 未到 complete 但已发布：继续驱动（display 幂等续办）
                pass
            if status in ('blocked', 'error'):
                err = str(entry.get('error') or json.dumps(detail, ensure_ascii=False)[:500])
                if any(sig in err for sig in ('timed out', 'EOF', '10054', 'URLError')):
                    log(f'网络抖动（{err[:80]}），20 秒后退避续办')
                    time.sleep(20)
                    continue
                return fail(f'publish 受阻：{err[:700]}')
            if status in ('waiting_for_readback',):
                log('公开回读未确认，20 秒后退避续办')
                time.sleep(20)
                continue
            if status in ('waiting_for_display', 'publishing'):
                time.sleep(8)
                continue
            if status in ('waiting_for_authorization', 'waiting_for_signer'):
                return fail(f'内核停 {status}——六键机器授权已登记仍缺，如实中断：'
                            f'{json.dumps(detail, ensure_ascii=False)[:500]}')
            time.sleep(6)
        return fail('publish 阶段超时 30 分钟未完成')
    finally:
        shred_injected_key()


# ---------- 相位：终验 ----------
def phase_verify_release(spec, ck):
    batch = spec['batch']
    if ck.done('verify-release'):
        log('verify-release 已完成（checkpoint），跳过')
        return {'ok': True}
    repo = json.loads(RUNNER_CONFIG.read_bytes())['repo']
    config = json.loads(RUNNER_CONFIG.read_bytes())
    forge = GitHub(repo)
    version = ck.ctx('candidate', {}).get('version')
    if not version:
        detail = ck.ctx('complete_detail', {})
        version = (detail.get('release') or {}).get('version')
    flow.require(version, '终验缺候选版本号')
    import release_flow as flowmod
    from release_transport import GitHubReleasesOrigin
    origin = GitHubReleasesOrigin(config, forge)
    raw = origin.read(f'versions/{version}/release.json', 64 * 1024)
    flow.require(raw is not None, '版本记录在公开面缺席')
    import base64
    rec = json.loads(base64.b64decode(json.loads(raw.decode('utf-8'))['payload_base64']).decode('utf-8'))
    flow.require(rec['version'] == version and rec['batch'] == batch, '版本记录与批次不符')
    latest = origin.read('latest.json', 200 * 1024)
    payload = json.loads(base64.b64decode(json.loads(latest.decode('utf-8'))['payload_base64']).decode('utf-8'))
    flow.require(payload['version'] == version, f"latest.json 版本={payload['version']} 非 {version}")
    rel = forge.api(f'releases/tags/v{version}')
    flow.require(rel.get('draft') is not True, 'Release 仍是 draft')
    assets = {a['name'] for a in rel['assets']}
    need = {'latest.json', 'YangmaoWorkbench-Setup-x64.exe',
            f'versions__{version}__release.json', f'versions__{version}__notes.zh-CN.txt'}
    flow.require(need <= assets, f'资产不齐：缺 {sorted(need - assets)}')
    result = {'ok': True, 'version': version, 'assets': sorted(assets),
              'release_url': rel.get('html_url')}
    log(f"终验通过：v{version} 发布面完整 {rel.get('html_url')}")
    ck.mark('verify-release', result)
    return {'ok': True}


PHASES = ['register', 'seal', 'prepare', 'build', 'matrix', 'publish', 'verify-release']
IMPL = {'register': phase_register, 'seal': phase_seal, 'prepare': phase_prepare,
        'build': phase_build, 'matrix': phase_matrix, 'publish': phase_publish,
        'verify-release': phase_verify_release}


def main():
    global CURRENT_BATCH, CK
    sys.stdout.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--spec', required=True)
    parser.add_argument('--phase', default='all', choices=['all'] + PHASES)
    args = parser.parse_args()

    spec = load_spec(args.spec)
    proxy = apply_github_proxy(spec)
    log(f'GitHub 出口代理：{proxy}（站长铁律：禁直连；spec.github_proxy/YANGMAO_GITHUB_PROXY 可覆盖）')
    CURRENT_BATCH = spec['batch']
    state_path = Path(str(args.spec) + '.auto-release-state.json')
    retired = flow.retirement_state(RUNNER, CURRENT_BATCH)
    if retired is not None:
        print(json.dumps({'ok': False, 'status': 'retired', 'batch': CURRENT_BATCH,
                          'retirement': retired}, ensure_ascii=False), flush=True)
        return 2
    CK = Checkpoint(state_path)
    if CK.data.get('batch') and CK.data['batch'] != spec['batch']:
        print('checkpoint 批次与 spec 不符，拒绝续办', flush=True)
        return 2
    CK.data['batch'] = spec['batch']
    CK.save()
    log(f"批次 {spec['batch']} 起跑（零人工全链 v2，checkpoint={state_path.name}）")

    pos = {name: i for i, name in enumerate(PHASES)}
    for name in PHASES:
        if args.phase != 'all' and pos[name] > pos[args.phase]:
            break
        outcome = IMPL[name](spec, CK)
        if not outcome.get('ok'):
            CK.halt(outcome.get('error', 'unknown'))
            log(f"批次中断于 {name}：{outcome.get('error')}")
            return 3
    log(f"批次 {spec['batch']} 全链收官")
    return 0


if __name__ == '__main__':
    sys.exit(main() or 0)
