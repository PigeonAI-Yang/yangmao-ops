"""Local audio contracts adapted from YGWW's audio-first workflow."""
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_DEFAULT_WORKSPACE = Path('J:/PigeonYang/yangmao-workspace')


def workspace_root():
    env = os.environ.get('YANGMAO_WORKSPACE')
    if env:
        return Path(env)
    if (_DEFAULT_WORKSPACE / 'video').is_dir():
        return _DEFAULT_WORKSPACE
    return _HERE


ROOT = workspace_root()
VIDEO = ROOT / 'video'
EPISODES = VIDEO / 'episodes'
MEDIA_EPISODES = Path('G:/Yangmao-Media/workspace/video/episodes')
LOCAL_PROJECT = Path(os.environ.get('YANGMAO_WORKSPACE', 'J:/PigeonYang/yangmao-workspace'))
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


_DLL_DIRECTORY_HANDLES = []


def nvidia_runtime_dirs():
    """Return CUDA runtime directories shipped inside the active Python environment."""
    dirs = []
    seen = set()
    for entry in sys.path:
        if not entry:
            continue
        nvidia = Path(entry) / 'nvidia'
        if not nvidia.is_dir():
            continue
        for package in sorted(nvidia.iterdir()):
            if not package.is_dir():
                continue
            for leaf in ('bin', 'lib'):
                directory = package / leaf
                key = os.path.normcase(os.path.normpath(str(directory)))
                if directory.is_dir() and key not in seen:
                    seen.add(key)
                    dirs.append(directory)
    return dirs


def activate_nvidia_runtime():
    """Make pip-installed NVIDIA DLLs visible before loading faster-whisper/ctranslate2."""
    dirs = nvidia_runtime_dirs()
    if os.name == 'nt' and hasattr(os, 'add_dll_directory'):
        for directory in dirs:
            try:
                _DLL_DIRECTORY_HANDLES.append(os.add_dll_directory(str(directory)))
            except OSError:
                pass
    current = os.environ.get('PATH', '')
    existing = {os.path.normcase(os.path.normpath(part)) for part in current.split(os.pathsep) if part}
    prepend = [str(directory) for directory in dirs
               if os.path.normcase(os.path.normpath(str(directory))) not in existing]
    if prepend:
        os.environ['PATH'] = os.pathsep.join(prepend + ([current] if current else []))
    return dirs


def audio_duration(path):
    result = run(['ffmpeg', '-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', '24000', '-f', 's16le', '-'], capture_output=True)
    return len(result.stdout) / 48000


def chars(text):
    return ''.join(c.lower() for c in text if c.isalnum())


MAX_DISPLAY_CAPTION_LEN = 32
MAX_SPOKEN_CAPTION_CHARS = 38
_CAPTION_BREAK_PUNCT = re.compile(r'([，。！？；：、!?;]|(?<!\d),|,(?!\d)|(?<!\d):|:(?!\d)|\.(?=\s|$))')
_BANNED_DISPLAY_PUNCT = re.compile(r'[，。！？；：、!?;]|(?<!\d),|,(?!\d)|(?<!\d):|:(?!\d)')
_STRIP_DISPLAY_PUNCT = re.compile(r'[，。！？；：、!?;""\'\'“”‘’「」『』（）()【】《》…—–]|(?<!\d),|,(?!\d)|(?<!\d):|:(?!\d)|(?<!\w)\.(?=\s|$)')
_ASCII_WORD_CHAR = re.compile(r'[A-Za-z0-9._/%$-]')
_SOFT_SPLIT_AFTER = set('的了在和跟与但而把让给用是就也还后里上下能会都要对向从到按为将及或并且再更只已仍正刚却又把被')
_PROTECTED_BIGRAMS = {
    '对话', '对应', '对比', '对象', '现在', '以后', '然后', '正在',
    '可以', '已经', '还是', '还有', '或者', '并且', '使用', '进行',
    '功能', '能力',
}


def _transcribe_caption(text):
    try:
        import caption_transcribe
    except ImportError:
        from . import caption_transcribe
    return caption_transcribe.transcribe(text)


def format_display_caption(text):
    """Build a clean single-line screen caption from a spoken caption segment.

    Applies Scheme B numeral transcription and removes sentence punctuation
    while keeping decimals, domains, ratios, percentages, model names,
    thousand-separator commas (1,600) and clock colons (08:00).
    """
    converted = _transcribe_caption(text.strip())
    # Replace sentence separators with spaces when between non-space tokens so
    # merged short clauses remain readable without glued words.
    cleaned = _STRIP_DISPLAY_PUNCT.sub(' ', converted)
    # Remove spaces directly between two CJK characters only if they weren't
    # separating distinct clauses; collapse all runs to single spaces first.
    cleaned = re.sub(r'\s+', ' ', cleaned).strip()
    return cleaned


def _safe_split_positions(segment):
    """Return candidate character indices inside segment that never split ASCII tokens."""
    n = len(segment)
    positions = []
    for i in range(1, n):
        left, right = segment[i - 1], segment[i]
        # Never cut inside an ASCII word, number, version, domain, or currency token.
        if _ASCII_WORD_CHAR.match(left) and _ASCII_WORD_CHAR.match(right):
            continue
        if segment[i - 1:i + 1] in _PROTECTED_BIGRAMS:
            continue
        positions.append(i)
    return positions


def _split_long_segment(segment, max_display_len=MAX_DISPLAY_CAPTION_LEN):
    """Recursively split an overlong spoken segment at natural boundaries without dropping text."""
    seg = segment.strip()
    if not seg:
        return []
    disp = format_display_caption(seg)
    if len(disp) <= max_display_len and len(chars(seg)) <= MAX_SPOKEN_CAPTION_CHARS:
        return [seg]
    positions = _safe_split_positions(seg)
    if not positions:
        mid = len(seg) // 2
        return _split_long_segment(seg[:mid], max_display_len) + _split_long_segment(seg[mid:], max_display_len)
    target = len(seg) / 2.0

    def score(pos):
        dist = abs(pos - target)
        left, right = seg[pos - 1], seg[pos]
        bonus = 0.0
        if left.isspace() or right.isspace():
            bonus -= 4.0
        elif left in _SOFT_SPLIT_AFTER:
            bonus -= 2.5
        elif (left.isascii() != right.isascii()):
            bonus -= 1.0
        return dist + bonus

    cut = min(positions, key=score)
    left_part = seg[:cut].strip()
    right_part = seg[cut:].strip()
    if not left_part or not right_part:
        mid = positions[len(positions) // 2]
        left_part, right_part = seg[:mid].strip(), seg[mid:].strip()
    return _split_long_segment(left_part, max_display_len) + _split_long_segment(right_part, max_display_len)


def build_captions(narration, max_display_len=MAX_DISPLAY_CAPTION_LEN):
    """Deterministically split continuous narration into short spoken & display captions.

    Never drops characters or hard-truncates display lines, and never merges across
    line/paragraph boundaries so opening, summary, mainline, and closing anchors stay intact.
    """
    if not isinstance(narration, str) or not chars(narration):
        raise ValueError('Narration must contain spoken text')
    spoken_all = []
    for raw_line in narration.splitlines():
        line = raw_line.strip()
        if not line or not chars(line):
            continue
        tokens = _CAPTION_BREAK_PUNCT.split(line)
        clauses = []
        buf = ''
        for tok in tokens:
            if not tok:
                continue
            if _CAPTION_BREAK_PUNCT.fullmatch(tok):
                buf += tok
                if chars(buf):
                    clauses.append(buf.strip())
                buf = ''
            else:
                if buf and chars(buf):
                    clauses.append(buf.strip())
                    buf = ''
                buf = tok
        if buf and chars(buf):
            clauses.append(buf.strip())

        # Merge very short lead-in fragments (e.g. "第一，", "第二条，", "另外，")
        # with the following clause inside the same line when the combined caption
        # stays concise and does not cross a strong sentence terminator.
        merged = []
        i = 0
        while i < len(clauses):
            cur = clauses[i]
            while (
                i + 1 < len(clauses)
                and not re.search(r'[。！？；!?]$', cur)
                and len(format_display_caption(cur)) <= 5
            ):
                nxt = clauses[i + 1]
                candidate = cur + nxt
                cand_disp = format_display_caption(candidate)
                if len(cand_disp) <= min(26, max_display_len) and len(chars(candidate)) <= 32:
                    cur = candidate
                    i += 1
                else:
                    break
            merged.append(cur)
            i += 1

        for clause in merged:
            spoken_all.extend(_split_long_segment(clause, max_display_len=max_display_len))

    display_all = [format_display_caption(c) for c in spoken_all]
    validate_captions(spoken_all, display_all, narration=narration)
    return spoken_all, display_all


def validate_captions(texts, display, narration=None):
    """Hard guardrail against overlong captions, 32-char hard truncation, and banned punctuation."""
    if not texts or any(not isinstance(t, str) or not chars(t) for t in texts):
        raise ValueError('Captions must contain spoken text')
    if narration is not None and chars(''.join(texts)) != chars(narration):
        raise ValueError('Captions must cover the complete narration in order')
    if len(display) != len(texts) or any(
        not isinstance(t, str) or not t.strip() or len(t) > MAX_DISPLAY_CAPTION_LEN for t in display
    ):
        raise ValueError(f'Display captions need one nonempty string per caption, at most {MAX_DISPLAY_CAPTION_LEN} characters')
    for idx, (spoken, shown) in enumerate(zip(texts, display), 1):
        spoken_chars = chars(spoken)
        if len(spoken_chars) > MAX_SPOKEN_CAPTION_CHARS:
            raise ValueError(
                f'Caption {idx} is too long ({len(spoken_chars)} spoken chars > {MAX_SPOKEN_CAPTION_CHARS}); '
                'split long sentences into short captions instead of packing whole sections into one cue'
            )
        transcribed_chars = chars(_transcribe_caption(spoken))
        shown_chars = chars(shown)
        dropped = len(transcribed_chars) - len(shown_chars)
        ratio = len(shown_chars) / max(1, len(transcribed_chars))
        if (dropped >= 6 and ratio < 0.65) or (len(shown) >= 28 and dropped >= 5):
            raise ValueError(
                f'Display caption {idx} appears truncated ({len(transcribed_chars)} spoken chars -> '
                f'{len(shown_chars)} display chars): {shown!r}; split the caption instead of slicing to 32 chars'
            )
        bad_punct = _BANNED_DISPLAY_PUNCT.search(shown)
        if bad_punct:
            raise ValueError(
                f'Display caption {idx} contains disallowed separator punctuation {bad_punct.group(0)!r}: {shown!r}; '
                'split on punctuation or use daily_run.py prepare-episode'
            )
    return texts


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
    if data.get('captions'):
        texts = data['captions']
        display = data.get('caption_display', texts)
    else:
        texts, auto_display = build_captions(data['narration'])
        display = data.get('caption_display', auto_display)
    return validate_captions(texts, display, narration=data['narration'])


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
