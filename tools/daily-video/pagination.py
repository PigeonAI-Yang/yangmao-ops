"""Fit natural paragraphs into the approved window and map pages to master audio."""
import re
from fontTools.ttLib import TTFont
from common import VIDEO, caption_texts, chars, read


def paginate(paragraphs):
    layout = read(VIDEO / 'templates/terminal/layout.json')
    font = TTFont(VIDEO / 'templates/terminal/assets/fonts/body.ttf')
    cmap = font.getBestCmap()
    metrics = font['hmtx'].metrics
    units = font['head'].unitsPerEm

    def lines(text):
        count, width = 1, 0
        for char in text:
            if char == '\n':
                count += 1
                width = 0
                continue
            glyph = cmap.get(ord(char))
            advance = metrics[glyph][0] / units * layout['font_size'] if glyph else layout['font_size']
            advance += layout['letter_spacing']
            if width + advance > layout['body_width']:
                count += 1
                width = 0
            width += advance
        return count

    def height(parts):
        return sum(lines(p) * layout['line_height'] for p in parts) + max(0, len(parts) - 1) * layout['paragraph_gap']

    fragments = []
    for paragraph in paragraphs:
        remaining = paragraph
        while remaining and height([remaining]) > layout['body_height']:
            # Split only an oversized paragraph; prefer a natural sentence/clause boundary.
            lo, hi = 1, len(remaining)
            while lo < hi:
                middle = (lo + hi + 1) // 2
                if height([remaining[:middle]]) <= layout['body_height']:
                    lo = middle
                else:
                    hi = middle - 1
            boundaries = [m.end() for m in re.finditer('[。！？；，]', remaining[:lo])]
            cut = boundaries[-1] if boundaries else lo
            fragments.append(remaining[:cut])
            remaining = remaining[cut:]
        if remaining:
            fragments.append(remaining)
    pages, page = [], []
    for fragment in fragments:
        if page and height(page + [fragment]) > layout['body_height']:
            pages.append(page)
            page = []
        page.append(fragment)
    if page:
        pages.append(page)
    font.close()
    if ''.join(''.join(p) for p in pages) != ''.join(paragraphs):
        raise RuntimeError('Pagination lost or reordered text')
    return pages


def article_scenes(data, timing):
    article = data['article']
    pages = paginate(article['body'])
    if chars(''.join(article['body'])) != timing['characters']:
        raise ValueError('The article and continuous narration must contain identical text')
    offsets, offset = [], 0
    for paragraphs in pages:
        offsets.append(offset)
        offset += len(chars(''.join(paragraphs)))
    starts = [0] + [timing['character_starts'][offset] for offset in offsets[1:]]
    ends = starts[1:] + [timing['duration']]
    scenes = []
    for i, (paragraphs, offset, start, end) in enumerate(zip(pages, offsets, starts, ends)):
        if end <= start:
            raise ValueError('Ambiguous page boundary; inspect audio alignment')
        focus, char_index = [], offset
        for paragraph in paragraphs:
            for phrase in caption_texts({'narration': paragraph}):
                focus.append({'text': phrase, 'start': round(max(0, timing['character_starts'][char_index] - start), 4), 'flow': True})
                char_index += len(chars(phrase))
        for j, mark in enumerate(focus):
            mark['end'] = focus[j + 1]['start'] if j + 1 < len(focus) else round(end - start, 4)
        focus = [mark for mark in focus if mark['end'] > mark['start']]
        screen = {**article, 'body': paragraphs, 'focus': focus, 'page_transition': i > 0}
        scenes.append({'id': f'page-{i + 1}', 'kind': 'article', 'start': round(start, 4), 'duration': round(end - start, 4),
                       'screen': screen, 'source': None, 'visual': None})
    return scenes
