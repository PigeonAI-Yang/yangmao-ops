"""Synthesize daily narration with local CosyVoice 3."""
import random
import re
import sys

from common import COSY_RUNTIME, DAILY_SYNTHESIS, narration_paragraphs
from voice_chunks import sentence_groups

DIGITS = '零一二三四五六七八九'
CURRENCY = re.compile(r'(?<![\w.,-])(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]+)?(?=\s*(?:美元|加元|澳元|新西兰元|新加坡元|港元|港币|日元|韩元|人民币|英镑|欧元|元|美分|便士|日圆))', re.ASCII)


def mandarin_amount(value):
    integer, _, fraction = value.replace(',', '').partition('.')
    remaining = int(integer)
    sections = []
    for scale in ('', '万', '亿', '兆'):
        remaining, section = divmod(remaining, 10000)
        words = ''
        pending_zero = False
        for place, unit in ((1000, '千'), (100, '百'), (10, '十'), (1, '')):
            digit = section // place % 10
            if digit:
                words += ('零' if pending_zero else '') + DIGITS[digit] + unit
                pending_zero = False
            elif words:
                pending_zero = True
        if words:
            sections.append((scale, section, words))
        if not remaining:
            break
    if remaining:
        raise ValueError(f'Monetary amount out of range: {value}')
    result = ''
    previous_position = None
    scales = ('', '万', '亿', '兆')
    for scale, section, words in reversed(sections):
        position = scales.index(scale)
        if not result and words.startswith('一十'):
            words = words[1:]
        if result and (previous_position - position > 1 or section < 1000):
            result += '零'
        result += words + scale
        previous_position = position
    return (result or '零') + ('点' + ''.join(DIGITS[int(d)] for d in fraction) if fraction else '')


def spoken_text(text, pronunciation):
    if pronunciation:
        terms = sorted(pronunciation, key=len, reverse=True)
        exact = '|'.join(r'(?<![A-Za-z0-9_])' + re.escape(t) + r'(?![A-Za-z0-9_])'
                         for t in terms)
        text = re.sub(exact, lambda m: pronunciation[m[0]], text)
    return CURRENCY.sub(lambda m: mandarin_amount(m[0]), text)


def daily_groups(data):
    sentences = [(i, text) for i, paragraph in enumerate(narration_paragraphs(data))
                 for text, _ in sentence_groups(paragraph, {**DAILY_SYNTHESIS, 'max_sentences': 1})]
    signoff = sentences.pop() if data.get('isolate_fixed_signoff') else None
    size = 3
    for start in range(0, len(sentences), size):
        chunk = sentences[start:start + size]
        text = chunk[0][1] + ''.join(('\n' if i != before else '') + sentence
                                     for (before, _), (i, sentence) in zip(chunk, chunk[1:]))
        yield chunk[0][0], chunk[-1][0], len(chunk), text
    if signoff:
        yield signoff[0], signoff[0], 1, signoff[1]


def synthesize_daily(data, profile, settings):
    import numpy as np
    import torch

    repo = COSY_RUNTIME / 'runtimes/CosyVoice-source'
    sys.path[:0] = [str(repo), str(repo / 'third_party/Matcha-TTS')]
    from cosyvoice.cli.cosyvoice import AutoModel

    model = AutoModel(model_dir=profile['model'], fp16=False, load_trt=False, load_vllm=False)
    prompt = 'You are a helpful assistant. ' + profile['instruction'] + '<|endofprompt|>'
    speaker_id = 'daily-cosyvoice'
    reference = profile['reference']
    model.add_zero_shot_spk(prompt, reference, speaker_id)
    rate = model.sample_rate
    tracks, rows = [], []
    previous = None
    frame = rate // 100
    margin = round(.07 * rate)
    offset = 0
    for first, last, count, text in daily_groups(data):
        spoken = spoken_text(text, profile['pronunciations'])
        random.seed(settings['seed'])
        np.random.seed(settings['seed'])
        torch.manual_seed(settings['seed'])
        with torch.inference_mode():
            takes = list(model.inference_instruct2(
                spoken, prompt, reference, zero_shot_spk_id=speaker_id,
                stream=False, speed=profile['speed'], text_frontend=False,
            ))
        if len(takes) != 1:
            raise RuntimeError(f'CosyVoice returned {len(takes)} clips for group {len(rows) + 1}')
        wav = takes[0]['tts_speech'].detach().cpu().numpy().reshape(-1)
        if wav.size < frame or not np.isfinite(wav).all():
            raise RuntimeError(f'Invalid audio for group {len(rows) + 1}')
        windows = wav[:len(wav) // frame * frame].reshape(-1, frame)
        active = np.flatnonzero(np.sqrt(np.mean(windows**2, axis=1)) > 10**(-45/20))
        if not active.size:
            raise RuntimeError(f'No speech for group {len(rows) + 1}')
        clip = wav[max(0, active[0]*frame-margin):min(wav.size, (active[-1]+1)*frame+margin)]
        if tracks:
            pause = 'sentence_seconds' if previous == first else 'paragraph_seconds'
            gap = np.zeros(round((profile['cadence'][pause] - .14) * rate), dtype=np.float32)
            tracks.append(gap)
            offset += gap.size
        rows.append({'paragraph': first + 1, 'sentences': count, 'text': text,
                     'tts_input': spoken, 'start': offset/rate, 'raw_duration': clip.size/rate})
        tracks.append(clip)
        offset += clip.size
        previous = last
        print(f'COSYVOICE group {len(rows)} ({count} sentences): {clip.size/rate:.2f}s', flush=True)
    return np.concatenate(tracks), rate, rows
