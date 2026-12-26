"""Apply the accepted cadence to measured quiet intervals before final alignment."""
import re
import wave
from common import audio_duration, chars, digest, narration_paragraphs, read, require_voice, run, timing_key, write


def boundaries(data, config):
    positions, offset = {}, 0
    for paragraph in narration_paragraphs(data)[:-1]:
        offset += len(chars(paragraph))
        positions[offset] = ('paragraph', config['paragraph_seconds'])
    offset = 0
    total = len(chars(data['narration']))
    for index, char in enumerate(data['narration']):
        if char.isalnum():
            offset += 1
        sentence = char in '。！？!?' or char == '.' and (index + 1 == len(data['narration']) or data['narration'][index + 1].isspace())
        numeric_colon = index > 0 and index + 1 < len(data['narration']) and data['narration'][index - 1].isdigit() and data['narration'][index + 1].isdigit()
        colon = char in '：:' and not numeric_colon and data['narration'][index + 1:index + 3] != '//'
        if 0 < offset < total:
            if sentence:
                positions.setdefault(offset, ('sentence', config['sentence_seconds']))
            elif colon:
                positions.setdefault(offset, ('colon', config['colon_seconds']))
            elif char in '，、；,;' and 'within_sentence_seconds' in config:
                positions.setdefault(offset, ('within_sentence', config['within_sentence_seconds']))
    return positions


def select_edits(positions, starts, silences, config):
    selected, missed, used = [], [], set()
    priority = {'paragraph': 0, 'sentence': 1, 'colon': 1, 'within_sentence': 2}
    for index, (kind, target) in sorted(positions.items(), key=lambda item: (priority[item[1][0]], item[0])):
        left, right = starts[index - 1:index + 1]
        candidates = [(i, a, b) for i, (a, b) in enumerate(silences)
                      if i not in used and a >= left - .04 and b <= right + .4 and b > left and a < right + .03]
        # ASR can attach a boundary's quiet interval to the following word.
        if not candidates and kind in ('paragraph', 'sentence', 'colon'):
            candidates = [(i, a, b) for i, (a, b) in enumerate(silences)
                          if i not in used and a >= left - .04 and b <= right + .5 and b > left and a < right + .1]
        if not candidates:
            missed.append({'kind': kind, 'char_boundary': index, 'word_window': [left, right]})
            continue
        i, a, b = max(candidates, key=lambda item: item[2] - item[1])
        used.add(i)
        if kind == 'within_sentence' and b - a <= config['within_sentence_max_seconds']:
            continue
        if abs(b - a - target) >= .02:
            selected.append({'kind': kind, 'start': a, 'end': b, 'original_seconds': b - a,
                             'target_seconds': target, 'char_boundary': index})
    return sorted(selected, key=lambda item: item['start']), missed


def edit_quiet_intervals(source, output, edits):
    with wave.open(str(source), 'rb') as audio:
        params = audio.getparams()
        pcm = audio.readframes(audio.getnframes())
    frame_size = params.nchannels * params.sampwidth
    parts, cursor = [], 0
    for edit in edits:
        a, b = round(edit['start'] * params.framerate), round(edit['end'] * params.framerate)
        wanted = round(edit['target_seconds'] * params.framerate)
        if a < cursor or b <= a:
            raise ValueError('Quiet interval edits overlap or have invalid duration')
        if wanted < b - a:
            keep_left = wanted // 2
            cut_start, cut_end = a + keep_left, b - (wanted - keep_left)
            parts.append(pcm[cursor * frame_size:cut_start * frame_size])
            cursor = cut_end
        else:
            middle = (a + b) // 2
            parts.extend([pcm[cursor * frame_size:middle * frame_size], b'\0' * (wanted - (b - a)) * frame_size])
            cursor = middle
    parts.append(pcm[cursor * frame_size:])
    with wave.open(str(output), 'wb') as audio:
        audio.setparams(params)
        audio.writeframes(b''.join(parts))


def needs_cadence(voice):
    return bool(voice['profile'].get('cadence')) and voice.get('source_state') != 'processed' and voice.get('cadence', {}).get('status') != 'applied'


def apply_cadence(root, data):
    voice = require_voice(root, data)
    if not needs_cadence(voice):
        return
    timing = read(root / 'timings.json')
    if timing['key'] != timing_key(data, root):
        raise ValueError('Cadence requires alignment of the current uncalibrated recording')
    profile = voice['profile']
    config = profile['cadence']
    if profile.get('engine') == 'CosyVoice 3':
        config = {key: value for key, value in config.items() if not key.startswith('within_sentence_')}
    source = root / voice['audio_src']
    scan = run(['ffmpeg', '-hide_banner', '-i', source, '-af',
                f'silencedetect=noise={config["silence_threshold_db"]}dB:d=0.035', '-f', 'null', '-'], capture_output=True, text=True)
    silences, start = [], None
    for line in scan.stderr.splitlines():
        match = re.search(r'silence_start: ([0-9.]+)', line)
        if match:
            start = float(match[1])
        match = re.search(r'silence_end: ([0-9.]+)', line)
        if match and start is not None:
            silences.append((start, float(match[1])))
            start = None
    edits, missed = select_edits(boundaries(data, config), timing['character_starts'], silences, config)
    output = root / 'assets/voice/master-cadenced.wav'
    edit_quiet_intervals(source, output, edits)
    report = {'status': 'applied', 'config': config, 'source': voice['audio_src'], 'source_sha256': voice['audio_sha256'],
              'edits': edits, 'unmatched_boundaries': missed, 'tempo_applications': 0,
              'note': 'Only detected quiet intervals are edited; unmatched boundaries retain their natural timing.'}
    write(root / 'assets/voice/cadence.json', report)
    write(root / 'assets/voice/pre-cadence-alignment.json', timing)
    voice.update({'audio_src': output.relative_to(root).as_posix(), 'audio_sha256': digest(output),
                  'duration': audio_duration(output), 'cadence': {'status': 'applied', 'report_sha256': digest(root / 'assets/voice/cadence.json')}})
    write(root / 'assets/voice/master.json', voice)
    print(f'CADENCE {len(edits)} quiet intervals adjusted; {len(missed)} retained without a safe matching interval')
