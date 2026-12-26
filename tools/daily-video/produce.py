"""Local bulletin production. No publication, deployment or external AI APIs."""
import argparse
import json
import os
import shutil
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from common import AUDITION, COSY_MODEL, COSY_PYTHON, COSY_REFERENCE, ROOT, VIDEO, FORMAT, create_episode_directory, digest, episode, episode_path, read, require_voice, run, timing_key, write
from editorial import ZONE, validate, validate_daily
from picture import build, build_files, build_inputs
from terminal import template_preview
from audio_mix import mux_audio
from cadence import apply_cadence, needs_cadence

HERE = Path(__file__).resolve().parent
CLI = Path(os.environ.get('YANGMAO_HYPERFRAMES_CLI', 'J:/Users/yangda01/AppData/Local/npm-cache/_npx/702923228c2ce1e6/node_modules/hyperframes/bin/hyperframes.mjs'))
BROWSER = Path(os.environ.get('HYPERFRAMES_BROWSER_PATH', 'C:/Program Files/Google/Chrome/Application/chrome.exe'))
ENV = {**os.environ, 'PYTHONUTF8': '1', 'DO_NOT_TRACK': '1', 'HYPERFRAMES_BROWSER_PATH': str(BROWSER),
       'XDG_STATE_HOME': os.environ.get('XDG_STATE_HOME', str(VIDEO / '.runtime'))}


def companion_source_line(story):
    source = story['source']
    if source.get('evidence_mode') == 'archived_announcement':
        archive = source['archive']
        retrieval = archive['retrieval']
        if retrieval['precision'] == 'execution_window':
            observed = f"原工具执行窗口 {retrieval['start']} — {retrieval['end']}；HTTP/cache时刻未知"
        elif retrieval['precision'] == 'timestamp':
            observed = f"原观察 {retrieval['at']}"
        else:
            observed = f"原获取时刻未知：{retrieval['note']}"
        note = f"历史官方公告；{observed}；复读 {archive['reread_at']}，非在线核验；原件 {archive['file']}"
    else:
        note = f"核验 {source['verified_at']}"
    return f'- {story["screen"].get("title", story["id"])}: {source["url"]}（{note}）'


def state(root, stage, **values):
    prior = read(root / 'checkpoint.json') if (root / 'checkpoint.json').exists() else {}
    write(root / 'checkpoint.json', {**prior, 'stage': stage, 'updated_at': datetime.now(ZONE).isoformat(), **values})


@contextmanager
def lock():
    VIDEO.mkdir(exist_ok=True)
    target = VIDEO / '.production.lock'
    try:
        handle = target.open('x', encoding='utf-8')
    except FileExistsError:
        raise RuntimeError(f'Production is owned by another run; inspect {target}; never clear it blindly')
    try:
        with handle:
            handle.write(json.dumps({'pid': os.getpid(), 'started_at': datetime.now(ZONE).isoformat()}))
        yield
    finally:
        target.unlink()


def editorial_check(root, data):
    if is_daily(data):
        result = validate_daily(data)
        write(root / 'editorial-check.json', result)
        if not result['ok']:
            raise ValueError('; '.join(result['errors']))
        return
    result = validate(data)
    if data.get('mode') in ('article', 'explainer'):
        write(root / 'editorial-check.json', result)
        if not result['ok']:
            raise ValueError('; '.join(result['errors']))
        return


def fresh_build(root, data):
    if is_daily(data):
        import daily_hf
        receipt = read(root / 'build-receipt.json')
        plan = daily_hf.production_plan(root, ROOT / receipt.get('hf_plan',''), data)
        voice = require_voice(root,data)
        timing = read(root/'timings.json')
        if timing['key'] != timing_key(data,root) or receipt.get('duration') != timing['duration']:
            raise ValueError('Stale daily timing')
        expected = daily_hf.verify(root,plan,data,timing,voice)
        if receipt.get('files') != expected or receipt.get('master') != voice['audio_sha256']:
            raise ValueError('Daily build receipt differs from approved compositions or master')
        return receipt
    from adaptive import require_layout_report
    require_layout_report(root, data)
    require_voice(root, data)
    if read(root / 'timings.json')['key'] != timing_key(data, root):
        raise ValueError('Stale alignment; run align')
    receipt = read(root / 'build-receipt.json')
    if receipt['inputs'] != build_inputs(root) or receipt['files'] != build_files(root):
        raise ValueError('Stale picture; run build and check')
    return receipt


def hyperframes(root, *args, capture=False):
    if not CLI.is_file() or not BROWSER.is_file():
        raise FileNotFoundError('Run doctor and configure the existing local HyperFrames/Chrome paths')
    return run(['node', CLI, *args], cwd=root, env=ENV, capture_output=capture, text=True, encoding='utf-8')


def is_daily(data):
    return data.get('mode','daily') not in ('article','explainer')


def execute(args):
    if args.command in ('daily-review','daily-review-check','daily-studio'):
        import daily_hf
        plan=episode_path(args.episode or '')
        if plan.name!='hf-shots.json' or not plan.is_relative_to(VIDEO/'episodes'):
            raise ValueError('Specify video/episodes/<date>/.../hf-shots.json; cannot submit a standalone HTML page')
        project=plan.parent/'hf-review'
        draft=read(plan.parent/'episode-plan.json')
        if not is_daily(draft) or plan.relative_to(VIDEO/'episodes').parts[0]!=draft['edition_date']:
            raise ValueError('Daily plan must belong to the named daily edition')
        if args.command=='daily-review':
            daily_hf.review(plan)
        else:
            daily_hf.verify(project,plan,draft,daily_hf.clock_for_review(draft))
        if args.command=='daily-studio':
            hyperframes(project,'preview','--background','--port',str(args.port))
        print(project)
        return
    if args.command == 'template':
        print(template_preview(args.variant))
        if args.variant in ('cards', 'adaptive'):
            if args.variant == 'cards':
                from card_preview import PREVIEW
            else:
                from adaptive_preview import PREVIEW
            print(f'Silent review: {PREVIEW / "review.html"}')
        return
    if args.command == 'doctor':
        paths = {'tts_python': COSY_PYTHON, 'asr_python': AUDITION / '.venv-asr-local/Scripts/python.exe',
                 'tts_model': COSY_MODEL / 'cosyvoice3.yaml', 'tts_reference': COSY_REFERENCE, 'hyperframes': CLI, 'chrome': BROWSER,
                 'visual_assets': Path(os.environ.get('YANGMAO_VISUAL_RUNTIME', 'J:/PigeonYang/sites/ygww/video/templates/daily-paper')) / 'assets/gsap.min.js'}
        status = {key: {'path': str(value), 'exists': value.exists()} for key, value in paths.items()}
        status.update({name: {'path': shutil.which(name), 'exists': bool(shutil.which(name))} for name in ('node', 'ffmpeg', 'ffprobe')})
        print(json.dumps(status, ensure_ascii=False, indent=2))
        if not all(item['exists'] for item in status.values()):
            raise RuntimeError('Missing local prerequisite; no downloads or service restarts were attempted')
        return
    if args.command == 'init':
        if not args.input:
            raise ValueError('Use init --input <source-backed-plan.json>; see video/examples/episode.json')
        data = read(args.input)
        report = validate(data)
        if not report['ok']:
            raise ValueError('; '.join(report['errors']))
        folder = data['edition_date']
        if data.get('mode') in ('article', 'explainer'):
            import re
            slug = data.get('slug', 'article')
            if not re.fullmatch('[a-z][a-z0-9-]*', slug):
                raise ValueError('Article slug must use lowercase letters, digits and hyphens')
            folder += '-' + slug
        root = VIDEO / 'episodes' / folder
        if root.exists():
            raise FileExistsError(f'Resume the existing edition: {root}')
        create_episode_directory(root)
        (root / 'assets/voice').mkdir(parents=True)
        write(root / 'episode.json', data)
        state(root, 'draft', status='pending_review', edition_date=data['edition_date'])
        print(root)
        return
    root, data = episode(args.episode or VIDEO / 'episodes' / datetime.now(ZONE).date().isoformat())
    edition_folder=root.relative_to(VIDEO/'episodes').parts[0]
    if len(edition_folder)==10 and edition_folder[:4].isdigit() and (not is_daily(data) or edition_folder!=data['edition_date']):
        raise ValueError('A dated daily edition cannot use an alternate production route')
    if args.command == 'status':
        print(json.dumps(read(root / 'checkpoint.json'), ensure_ascii=False, indent=2))
        return
    try:
        editorial_check(root, data)
        if args.command == 'validate':
            print('PASS source fields, recency, expiry, authored claims; factual/human review still required')
            return
        if args.command in ('voice', 'align'):
            is_voice = args.command == 'voice'
            kind = 'qwen' if is_voice else 'asr'
            interpreter = Path(os.environ.get('YANGMAO_' + kind.upper() + '_PYTHON', str(AUDITION / f'.venv-{kind}-local/Scripts/python.exe')))
            if is_voice and is_daily(data) and not args.audio:
                interpreter = COSY_PYTHON
            command = [interpreter, HERE / f'{args.command}_worker.py', root]
            if is_voice:
                command += ['--device', args.device]
                for name in ('audio', 'audio_text', 'audio_state'):
                    if getattr(args, name):
                        command += ['--' + name.replace('_', '-'), getattr(args, name)]
            run(command, env=ENV)
            if is_voice and needs_cadence(require_voice(root, data)):
                asr = Path(os.environ.get('YANGMAO_ASR_PYTHON', str(AUDITION / '.venv-asr-local/Scripts/python.exe')))
                run([asr, HERE / 'align_worker.py', root], env=ENV)
                apply_cadence(root, data)
            state(root, 'voiced' if is_voice else 'aligned', status='pending_review', blocked=None)
        elif args.command == 'build':
            if needs_cadence(require_voice(root, data)):
                raise ValueError('Finish voice cadence before building visuals; run voice')
            timing = read(root / 'timings.json')
            if timing['key'] != timing_key(data, root):
                raise ValueError('Stale alignment; run align')
            if is_daily(data):
                import daily_hf
                if (root/'render-receipt.json').exists():
                    raise ValueError('Keep the delivered edition intact; build the replacement in a new edition revision')
                plan=daily_hf.production_plan(root,args.input,data)
                voice=require_voice(root,data)
                daily_hf.compile_project(root,plan,data,timing,voice)
                files=daily_hf.verify(root,plan,data,timing,voice)
                scenes=read(root/'scene-timing.json')['scenes']
                write(root/'build-receipt.json',{'hf_plan':plan.relative_to(ROOT).as_posix(),'files':files,'duration':timing['duration'],'master':voice['audio_sha256']})
            else:
                scenes = build(root, data, timing)
                write(root / 'build-receipt.json', {'inputs': build_inputs(root), 'files': build_files(root), 'duration': timing['duration']})
            label='羊毛团 讲解' if data.get('mode')=='explainer' else '羊毛团日报'
            lines = ['# '+label+' ' + data['edition_date'], '', data['narration'], '', '## 来源', '']
            if data.get('mode') in ('article', 'explainer'):
                lines += [f'- {s["name"]}: {s["url"]}（核验 {s.get("verified_at", "未公开")}）' for s in data.get('sources', [])]
            else:
                lines += [companion_source_line(s) for s in data['stories']]
            lines += ['', '## 待人工审核', '', '- 原稿完整性与画面表达 图文比例 字幕 声音 实际成片每个画面的可读性'] if data.get('mode')=='explainer' else ['', '## 待人工审核', '', '- 价格、资格、地区、到期与续费；新闻日期和影响；字幕/口播含义；成片每个画面的可读性。', '- 网站推广地址：https://ymtuan.live；不承诺商城已经开放交易。']
            (root / 'companion.md').write_text('\n'.join(lines) + '\n', encoding='utf-8')
            state(root, 'built', duration=timing['duration'], blocked=None)
            low, high = read(FORMAT)['suggested_range_seconds']
            if data.get('mode') not in ('article','explainer') and not low <= timing['duration'] <= high:
                print(f'NOTE measured duration {timing["duration"]:.1f}s; target about 120s ({low}–{high}s). Do not stretch accepted audio.')
            print(f'BUILT {len(scenes)} scenes: {root / "index.html"}')
        elif args.command == 'preview':
            fresh_build(root, data)
            hyperframes(root, 'preview', '--background', '--port', str(args.port))
            print(f'Preview: http://localhost:{args.port}/#project/{root.name}')
        elif args.command == 'check':
            fresh_build(root, data)
            scenes = read(root / 'scene-timing.json')['scenes']
            at = ','.join(str(round(s['start'] + s['duration'] / 2, 3)) for s in scenes)
            result = hyperframes(root, 'check', '--at', at, '--json', capture=True)
            (root / 'check.json').write_text(result.stdout, encoding='utf-8')
            report = json.loads(result.stdout)
            if not report.get('ok'):
                raise RuntimeError('HyperFrames check failed; inspect check.json')
            write(root / 'check-receipt.json', {'build_sha256': digest(root / 'build-receipt.json'), 'report_sha256': digest(root / 'check.json'), 'ok': True})
            state(root, 'checked', blocked=None)
            print('PASS layout checks; visual/audio/human review still required')
        elif args.command == 'render':
            receipt = fresh_build(root, data)
            checked = read(root / 'check-receipt.json')
            if not checked.get('ok') or checked['build_sha256'] != digest(root / 'build-receipt.json') or checked['report_sha256'] != digest(root / 'check.json'):
                raise ValueError('Check receipt is stale; run check')
            target = root / ('renders/' + data['slug'] + '.mp4') if data.get('mode') in ('article','explainer') else root / 'renders/yangmao-daily.mp4'
            if (root / 'render-receipt.json').exists():
                old = read(root / 'render-receipt.json')
                if old.get('build_sha256') == digest(root / 'build-receipt.json') and target.is_file() and old.get('sha256') == digest(target):
                    state(root, 'rendered', status='pending_review', blocked=None)
                    print(f'REUSE {target}')
                    return
            (root / 'renders').mkdir(exist_ok=True)
            state(root, 'rendering', blocked=None)
            hyperframes(root, 'render', '--quality', 'high', '--fps', '30', '--workers', '2', '--output', 'renders/picture.mp4')
            voice = require_voice(root, data)
            events = read(root / 'audio-mix.json')['events']
            mux_audio(root, root / 'renders/picture.mp4', root / voice['audio_src'], target, receipt['duration'], events)
            run(['ffmpeg', '-v', 'error', '-i', target, '-f', 'null', '-'])
            probe = json.loads(run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration,size:stream=codec_type,width,height,r_frame_rate', '-of', 'json', target], capture_output=True, text=True).stdout)
            visual = next(s for s in probe['streams'] if s['codec_type'] == 'video')
            profile = read(FORMAT)
            if (visual['width'], visual['height'], visual['r_frame_rate']) != (profile['width'], profile['height'], f'{profile["fps"]}/1') or not any(s['codec_type'] == 'audio' for s in probe['streams']) or abs(float(probe['format']['duration']) - receipt['duration']) > .15:
                raise RuntimeError('Encoded stream dimensions, audio or duration failed verification')
            write(root / 'render-receipt.json', {'build_sha256': digest(root / 'build-receipt.json'), 'sha256': digest(target), 'probe': probe,
                                               'master_audio_sha256': voice['audio_sha256'], 'final_tempo_processing': False, 'effects': events, 'decoded_without_errors': True, 'status': 'pending_review'})
            state(root, 'rendered', output=str(target), status='pending_review', blocked=None)
            print(target)
    except Exception as error:
        state(root, 'blocked', blocked={'command': args.command, 'reason': str(error)}, status='pending_review')
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['template', 'doctor', 'init', 'status', 'validate', 'voice', 'align', 'build', 'check', 'preview', 'render','daily-review','daily-review-check','daily-studio'])
    parser.add_argument('episode', nargs='?')
    parser.add_argument('--input', type=Path)
    parser.add_argument('--device', default='cuda:0')
    parser.add_argument('--port', type=int, default=4367)
    parser.add_argument('--variant', choices=['text', 'media', 'cards', 'adaptive'], default='text')
    parser.add_argument('--audio', type=Path)
    parser.add_argument('--audio-text', type=Path)
    parser.add_argument('--audio-state', choices=['raw', 'processed'])
    args = parser.parse_args()
    with lock():
        execute(args)


if __name__ == '__main__':
    main()
