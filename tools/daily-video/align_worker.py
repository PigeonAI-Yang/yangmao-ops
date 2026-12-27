"""Align the continuous master; scene choices do not affect this recording or its clock."""
import argparse
import os
import sys
from difflib import SequenceMatcher
from common import activate_nvidia_runtime, caption_texts, chars, digest, episode, read, require_voice, timing_key, write

os.environ['HF_HUB_OFFLINE'] = '1'
p = argparse.ArgumentParser(); p.add_argument('episode'); args = p.parse_args()
root, data = episode(args.episode)
voice = require_voice(root, data)
key = timing_key(data, root)
target = root/'timings.json'
if target.exists() and read(target).get('key') == key:
    print('REUSE master timings'); raise SystemExit(0)
audio = root/voice['audio_src']
length = voice['duration']
cache = root/'assets/voice/master-alignment.json'
if cache.exists() and read(cache).get('audio_sha256') == voice['audio_sha256']:
    aligned = read(cache); words = aligned['words']; transcript = aligned['transcript']
else:
    activate_nvidia_runtime()
    from faster_whisper import WhisperModel
    default = r'J:\Users\yangda01\.cache\huggingface\hub\models--mobiuslabsgmbh--faster-whisper-large-v3-turbo\snapshots\0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf'
    model = WhisperModel(os.environ.get('YANGMAO_ASR_MODEL', default), device=os.environ.get('YANGMAO_ASR_DEVICE', 'cuda'), compute_type=os.environ.get('YANGMAO_ASR_COMPUTE', 'float16'), cpu_threads=6, local_files_only=True)
    segments, _ = model.transcribe(str(audio), language='zh', word_timestamps=True, beam_size=5, vad_filter=False,
                                   initial_prompt='羊毛团日报，AI优惠与科技新闻。')
    words = []; transcript = ''
    for segment in segments:
        transcript += segment.text
        words.extend({'text': w.word, 'start': w.start, 'end': w.end} for w in segment.words or [])
    write(cache, {'audio_sha256': voice['audio_sha256'], 'transcript': transcript, 'words': words})
recognized = ''; observed = []
for word in words:
    token = chars(word['text'])
    for i, char in enumerate(token):
        recognized += char
        observed.append(word['start']+(word['end']-word['start'])*i/len(token))
authored = chars(data['narration'])


def matching_text(text):
    if data.get('locale') != 'zh-Hant' or sys.platform != 'win32' or not text:
        return text
    import ctypes
    # Simplify the characters for matching, while keeping authored offsets.
    units = len(text.encode('utf-16-le')) // 2
    mapped = ctypes.create_unicode_buffer(units + 1)
    count = ctypes.windll.kernel32.LCMapStringEx(
        'zh-CN', 0x02000000, text, units, mapped, units + 1, None, None, 0,
    )
    return mapped.value if count == units and len(mapped.value) == len(text) else text


matcher = SequenceMatcher(None, matching_text(authored), matching_text(recognized), autojunk=False)
mapped = {}
for a, b, size in matcher.get_matching_blocks():
    for k in range(size):
        mapped[a+k] = observed[b+k]
if not mapped:
    raise RuntimeError('No usable ASR alignment; inspect master audio')
positions = []; estimated = []
for pos in range(len(authored)):
    if pos in mapped:
        value = mapped[pos]
    else:
        left = max((k for k in mapped if k < pos), default=None)
        right = min((k for k in mapped if k > pos), default=None)
        if left is None:
            value = mapped[right]*pos/right if right else 0.0
        elif right is None:
            value = mapped[left]+(length-mapped[left])*(pos-left)/(len(authored)-left)
        else:
            value = mapped[left]+(mapped[right]-mapped[left])*(pos-left)/(right-left)
        estimated.append(pos)
    positions.append(round(max(0, min(value, length)), 4))
texts = caption_texts(data); starts = []; pos = 0
for text in texts:
    starts.append(positions[pos]); pos += len(chars(text))
ends = starts[1:]+[length]
if any(end <= start for start, end in zip(starts, ends)):
    raise RuntimeError('Ambiguous subtitle boundaries; inspect master-alignment.json')
captions = [{'text': text, 'start': start, 'duration': round(end-start, 4)} for text, start, end in zip(texts, starts, ends)]
write(target, {'key': key, 'duration': length, 'audio_src': voice['audio_src'], 'audio_sha256': voice['audio_sha256'],
               'characters': authored, 'character_starts': positions, 'captions': captions,
               'alignment': {'method': 'ASR words mapped to authored text', 'match_ratio': round(matcher.ratio(), 3),
                             'estimated_character_indices': estimated, 'transcript': transcript}})
print(f'MASTER TIMELINE {length:.3f}s; {len(captions)} captions; match={matcher.ratio():.3f}')
