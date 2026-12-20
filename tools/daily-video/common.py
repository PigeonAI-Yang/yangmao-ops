"""Local audio contracts adapted from YGWW's audio-first workflow."""
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VIDEO = ROOT / 'video'
EPISODES = VIDEO / 'episodes'
MEDIA_EPISODES = Path('G:/Yangmao-Media/workspace/video/episodes')
LOCAL_PROJECT = Path('J:/PigeonYang/yangmao-web')
AUDITION = Path(os.environ.get('YANGMAO_AUDIO_RUNTIME', 'J:/PigeonYang/sites/ygww/video/voice-auditions/2026-11-04-local-tts'))
COSY_RUNTIME = Path(os.environ.get('YANGMAO_COSYVOICE_RUNTIME', 'G:/checkpoints/yangmao-tts'))
COSY_PYTHON = Path(os.environ.get('YANGMAO_COSYVOICE_PYTHON', COSY_RUNTIME / 'runtimes/cosyvoice/Scripts/python.exe'))
COSY_MODEL = Path(os.environ.get('YANGMAO_COSYVOICE_MODEL', COSY_RUNTIME / 'Fun-CosyVoice3-0.5B-2512'))
COSY_REFERENCE = Path(os.environ.get('YANGMAO_COSYVOICE_REFERENCE', AUDITION / 'outputs/reference-serena.wav'))
PROFILE = VIDEO / 'voice-profile.json'
FORMAT = VIDEO / 'production-profile.json'
SYNTHESIS = {'mode': 'continuous', 'seed': 42, 'max_new_tokens': 8192}
DAILY_SYNTHESIS = {**SYNTHESIS, 'mode': 'grouped', 'max_sentences': 3, 'target_characters': 110, 'batch_size': 4}

COSY_SPEED = 1.05
COSY_SYNTHESIS = {'mode': 'cosyvoice-grouped', 'max_sentences': 3, 'seed': 42}
COSY_INSTRUCTION = '请用平稳亲切的普通话播报，清楚读出数字和名称，句尾自然收住。'
COSY_PRONUNCIATIONS = {
    'Dreamina': '[D][R][IY1][M][IY0][N][AH0]',
    'Higgsfield': '[HH][IH1][G][Z][F][IY2][L][D]',
    'Seedance': '[S][IY1][D][AE2][N][S]',
    'WorkBuddy': '[W][ER1][K] [B][AH1][D][IY0]',
    'OpenDesign': '[OW1][P][AH0][N] [D][IH0][Z][AY1][N]',
    'Topaz Studio': '[T][OW1][P][AE2][Z] [S][T][UW1][D][IY0][OW0]',
}


def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


def profile_for(data, *, legacy=False, cosy_speed=COSY_SPEED):
    profile = read(PROFILE)
    direction = data.get('voice_direction')
    if direction is not None:
        if not isinstance(direction, str) or not direction.strip():
            raise ValueError('voice_direction must be nonempty text')
        profile['instruction'] = direction.strip()
    if not legacy and data.get('mode', 'daily') == 'daily':
        pronunciations = data.get('voice_pronunciations', {})
        if not isinstance(pronunciations, dict) or any(
            not isinstance(k, str) or not k.strip() or not isinstance(v, str) or not v.strip()
            for k, v in pronunciations.items()
        ):
            raise ValueError('voice_pronunciations needs an object of exact phrases and spoken forms')
        profile.update(engine='CosyVoice 3', model=str(COSY_MODEL), reference=str(COSY_REFERENCE), speed=cosy_speed,
                       instruction=COSY_INSTRUCTION + (' ' + direction.strip() if direction else ''),
                       pronunciations={**COSY_PRONUNCIATIONS, **pronunciations},
                       tempo_change=f'Apply {cosy_speed:g}x once in CosyVoice synthesis.',
                       provenance='Owner-selected daily voice profile, 2026-11-22.')
    return profile


def write(path, value):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    target = Path(path)
    temporary = target.with_suffix(target.suffix + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    temporary.replace(target)


def digest(value):
    data = value.read_bytes() if isinstance(value, Path) else json.dumps(value, ensure_ascii=False, sort_keys=True).encode()
    return hashlib.sha256(data).hexdigest()


def run(args, **kwargs):
    return subprocess.run([str(x) for x in args], check=True, **kwargs)


def audio_duration(path):
    result = run(['ffmpeg', '-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', '24000', '-f', 's16le', '-'], capture_output=True)
    return len(result.stdout) / 48000


def chars(text):
    return ''.join(c.lower() for c in text if c.isalnum())


def narration_paragraphs(data):
    paragraphs = data.get('paragraphs') or data.get('article', {}).get('body')
    if data.get('mode') == 'explainer':
        paragraphs = [scene['narration'] for scene in data['scenes']]
    if not paragraphs and all(k in data for k in ('intro', 'stories', 'advert')):
        paragraphs = [data['intro']['narration']] + [s['narration'] for s in data['stories']] + [data['advert']['narration']]
    paragraphs = paragraphs or re.split(r'\n\s*\n', data['narration'])
    if any(not isinstance(p, str) or not chars(p) for p in paragraphs) or chars(''.join(paragraphs)) != chars(data['narration']):
        raise ValueError('Narration paragraphs must cover the spoken text in order')
    return paragraphs


def caption_texts(data):
    # Preserve decimal points and domains such as 9.99 and ymtuan.live.
    texts = data.get('captions') or re.findall(r'.+?(?:[，。！？；：、,!?;:]|\.(?=\s|$)|$)', data['narration'], re.S)
    if not texts or any(not isinstance(t, str) or not chars(t) for t in texts):
        raise ValueError('Captions must contain spoken text')
    if chars(''.join(texts)) != chars(data['narration']):
        raise ValueError('Captions must cover the complete narration in order')
    display = data.get('caption_display', texts)
    if len(display) != len(texts) or any(not isinstance(t, str) or not t.strip() or len(t) > 32 for t in display):
        raise ValueError('Display captions need one nonempty string per caption, at most 32 characters')
    return texts


def episode_path(path):
    resolved = Path(path).resolve()
    if resolved.is_relative_to(EPISODES):
        return resolved
    if resolved.is_relative_to(MEDIA_EPISODES):
        alias = EPISODES / resolved.relative_to(MEDIA_EPISODES)
        if alias.resolve() == resolved:
            return alias
    raise ValueError('Use video/episodes/<Beijing-date>/')


def create_episode_directory(root):
    if ROOT != LOCAL_PROJECT:
        root.mkdir(parents=True)
        return
    if not MEDIA_EPISODES.is_dir():
        raise FileNotFoundError(f'Yangmao media library unavailable: {MEDIA_EPISODES}')
    if EPISODES.resolve() == MEDIA_EPISODES:
        root.mkdir()
        return
    from _winapi import CreateJunction

    destination = MEDIA_EPISODES / root.name
    destination.mkdir()
    try:
        CreateJunction(str(destination), str(root))
    except OSError:
        destination.rmdir()
        raise


def episode(path, require_scenes=False):
    root = episode_path(path)
    if root == EPISODES:
        raise ValueError('Use video/episodes/<Beijing-date>/')
    data = read(root / 'episode.json')
    if data.get('schema_version') != 1 or not data.get('narration'):
        raise ValueError('Missing schema_version=1 or continuous narration')
    caption_texts(data)
    return root, data


def voice_key(data, profile, synthesis=SYNTHESIS):
    return digest({'narration': data['narration'], 'paragraphs': narration_paragraphs(data), 'profile': profile, 'synthesis': synthesis})


def require_voice(root, data):
    receipt = root / 'assets/voice/master.json'
    if not receipt.exists():
        raise ValueError('Generate or import continuous master audio first')
    value = read(receipt)
    audio = (root / value['audio_src']).resolve()
    if not audio.is_relative_to((root / 'assets/voice').resolve()) or not audio.is_file():
        raise ValueError('Invalid master audio path')
    synthesis = value['synthesis'] if value.get('method') == 'synthesize-grouped' else SYNTHESIS
    recorded_profile = value.get('profile', {})
    legacy = recorded_profile.get('engine') != 'CosyVoice 3'
    profile = profile_for(data, legacy=legacy, cosy_speed=recorded_profile.get('speed', COSY_SPEED))
    if value['key'] != voice_key(data, profile, synthesis) or value['audio_sha256'] != digest(audio):
        raise ValueError('Stale master audio; narration, profile or audio changed')
    return value


def timing_key(data, root):
    voice = require_voice(root, data)
    return digest({'audio': voice['audio_sha256'], 'narration': data['narration'], 'captions': caption_texts(data)})
