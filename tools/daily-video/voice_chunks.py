"""Group daily narration at complete sentence boundaries before synthesis."""
import re

from common import DAILY_SYNTHESIS, chars


def sentence_groups(paragraph, settings=DAILY_SYNTHESIS):
    boundaries = re.finditer(r'''(?:[。！？!?]+|\.(?=\s|$))["'”’」』）】]*''', paragraph)
    sentences = []
    start = 0
    for boundary in boundaries:
        sentence = paragraph[start:boundary.end()]
        if chars(sentence):
            sentences.append(sentence)
            start = boundary.end()
    if start < len(paragraph):
        tail = paragraph[start:]
        if not chars(tail) and sentences:
            sentences[-1] += tail
        else:
            sentences.append(tail)

    cursor = 0
    while cursor < len(sentences):
        remaining = len(sentences) - cursor
        size = min(settings['max_sentences'], remaining)
        if remaining == size + 1 and size > 2:
            size -= 1
        while size > 1 and len(''.join(sentences[cursor:cursor + size])) > settings['target_characters']:
            size -= 1
        yield ''.join(sentences[cursor:cursor + size]), size
        cursor += size


def synthesize_groups(model, paragraphs, profile, settings):
    import numpy as np

    output, groups = [], []
    sample_rate = None
    for paragraph_number, paragraph in enumerate(paragraphs, 1):
        chunks = list(sentence_groups(paragraph, settings))
        batch_size = settings['batch_size']
        for start in range(0, len(chunks), batch_size):
            batch = chunks[start:start + batch_size]
            waves, rate = model.generate_custom_voice(
                text=[text.strip() for text, _ in batch], language=profile['language'],
                speaker=profile['speaker'], instruct=profile['instruction'],
                max_new_tokens=settings['max_new_tokens'])
            if len(waves) != len(batch) or (sample_rate is not None and rate != sample_rate):
                raise RuntimeError(f'Unexpected TTS outputs for paragraph {paragraph_number}')
            sample_rate = rate
            for index, ((text, sentence_count), wave) in enumerate(zip(batch, waves, strict=True)):
                window = rate // 100
                windows = wave[:len(wave) // window * window].reshape(-1, window)
                active = np.flatnonzero(np.sqrt(np.mean(windows**2, axis=1)) > 10**(-45 / 20))
                if not len(active):
                    raise RuntimeError(f'No voice in paragraph {paragraph_number}, group {start + index + 1}')
                margin = round(.07 * rate)
                clip = wave[max(0, active[0] * window - margin):min(len(wave), (active[-1] + 1) * window + margin)]
                if output:
                    pause = 'sentence_seconds' if start + index else 'paragraph_seconds'
                    output.append(np.zeros(round(rate * profile['cadence'][pause]), dtype=np.float32))
                output.append(clip)
                groups.append({'paragraph': paragraph_number, 'sentences': sentence_count,
                               'text': text, 'raw_duration': len(clip) / rate})
    return np.concatenate(output), sample_rate, groups
