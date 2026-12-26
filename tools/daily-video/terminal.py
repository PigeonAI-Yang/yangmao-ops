"""Editable terminal-window layout shared by the template and daily episodes."""
import html
import json
import re
import shutil
import math
import random
import xml.etree.ElementTree as ET
from fractions import Fraction
from pathlib import Path
from common import ROOT, VIDEO, read, run

TEMPLATE = VIDEO / 'templates/terminal'


def media_only(visual):
    return bool(visual) and visual.get('layout', 'media-only') == 'media-only'


def media_dimensions(asset):
    if asset.suffix.lower() == '.svg':
        svg = ET.parse(asset).getroot()
        box = svg.get('viewBox', '').replace(',', ' ').split()
        dimensions = []
        for name, index in (('width', 2), ('height', 3)):
            value = re.fullmatch(r'([\d.]+)(?:px)?', svg.get(name, ''))
            dimensions.append(float(value[1]) if value else float(box[index]) if len(box) == 4 else 0)
    else:
        metadata = json.loads(run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
                                   'stream=width,height,sample_aspect_ratio:stream_side_data=rotation:stream_tags=rotate',
                                   '-of', 'json', asset], capture_output=True, text=True).stdout)
        stream = metadata['streams'][0]
        width, height = float(stream['width']), float(stream['height'])
        sar = stream.get('sample_aspect_ratio', '1:1')
        if sar not in ('N/A', '0:1'):
            width *= float(Fraction(sar.replace(':', '/')))
        rotation = next((s['rotation'] for s in stream.get('side_data_list', []) if 'rotation' in s),
                        stream.get('tags', {}).get('rotate', 0))
        dimensions = (height, width) if abs(float(rotation)) % 180 == 90 else (width, height)
    if any(not math.isfinite(v) or v <= 0 for v in dimensions):
        raise ValueError(f'Cannot measure media dimensions: {asset}')
    return tuple(dimensions)


def player_geometry(dimensions, layout, kind='video'):
    width, height = dimensions
    if any(not math.isfinite(v) or v <= 0 for v in (width, height)):
        raise ValueError('Media dimensions must be positive and finite')
    max_width, max_height = {'media-only': (1696, 776), 'split': (980, 506), 'focus': (1096, 506)}[layout]
    padding_x, padding_y = (48, 48) if kind == 'image' else (12, 82)
    scale = min((max_width - padding_x) / width, (max_height - padding_y) / height)
    return round(width * scale + padding_x, 3), round(height * scale + padding_y, 3)


def paper_outline(width, height, sid):
    def edge(length, seed):
        rng = random.Random(seed)
        position, depth, samples = 7, 5, []
        while position < length - 7:
            depth = min(10, max(2, depth + rng.uniform(-2.7, 2.7)))
            samples.append((position, depth))
            if rng.random() < .16:
                samples.append((position + .9, min(12, depth + 2.2)))
            position += rng.uniform(3.5, 13)
        return samples
    points = edge(width, 31)
    points += [(width - depth, position) for position, depth in edge(height, 53)]
    points += [(position, height - depth) for position, depth in reversed(edge(width, 79))]
    points += [(depth, position) for position, depth in reversed(edge(height, 97))]
    path = 'M' + ' L'.join(f'{x:.2f} {y:.2f}' for x, y in points) + 'Z'
    return f'''<svg class="paper-art" viewBox="0 0 {width} {height}" aria-hidden="true" data-layout-ignore>
      <defs>
        <path id="{sid}-paper-edge" d="{path}"/>
        <linearGradient id="{sid}-paper-wash" x2=".3" y2="1"><stop stop-color="#faf0dc"/><stop offset="1" stop-color="#e7d0a8"/></linearGradient>
        <pattern id="{sid}-paper-fiber" width="47" height="41" patternUnits="userSpaceOnUse"><path d="m4 9 7-1m18 20 6 1m-20 7 3-1" stroke="#9d8058" stroke-width=".65" opacity=".22"/><circle cx="22" cy="15" r=".7" fill="#9d8058" opacity=".18"/></pattern>
      </defs>
      <use href="#{sid}-paper-edge" transform="translate(3 5)" fill="#6d5435" opacity=".12"/>
      <use href="#{sid}-paper-edge" fill="url(#{sid}-paper-wash)" stroke="#cfb58b" stroke-width="1.4"/>
      <use href="#{sid}-paper-edge" fill="url(#{sid}-paper-fiber)" stroke="#fff8e8" stroke-width="1.8"/>
    </svg>'''


def player_outline(width, height):
    right, bottom, divider = width - 3, height - 3, height - 76
    return f'''<svg class="player-sketch" viewBox="0 0 {width} {height}" aria-hidden="true" data-layout-ignore>
      <path d="M18 4 Q{width*.28} 1 {width*.53} 4 T{right-17} 3 Q{right+1} 4 {right} 21 L{right-1} {bottom-18} Q{right} {bottom+1} {right-18} {bottom} Q{width*.68} {bottom-2} {width*.44} {bottom} T20 {bottom-1} Q2 {bottom} 3 {bottom-18} Q5 {height*.48} 3 21 Q2 4 18 4Z"/>
      <path class="sketch-echo" d="M22 7 Q{width*.43} 4 {right-19} 7 M{right-3} 27 Q{right-5} {height*.6} {right-3} {bottom-23} M{right-23} {bottom-4} Q{width*.54} {bottom-6} 23 {bottom-4}"/>
      <path d="M5 {divider+1} Q{width*.3} {divider-2} {width*.54} {divider+1} T{right-2} {divider}"/>
    </svg>'''


def screen_body(screen):
    if 'adaptive' in screen:
        from adaptive import adaptive_text
        return adaptive_text(screen['adaptive'])
    if 'card' in screen:
        from info_cards import card_text
        return card_text(screen['card'])
    body = screen.get('body')
    if body is None:
        body = [screen['highlight'], screen['detail']]
    if isinstance(body, str):
        body = body.split('\n\n')
    if not isinstance(body, list) or not body or any(not isinstance(p, str) or not p.strip() for p in body):
        raise ValueError('body must be text or a nonempty list of paragraphs')
    return body


def prepare_assets(root):
    target = root / 'assets'
    target.mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / 'brand/identity-v1/logos/symbol.svg', target / 'brand-sheep-v1.svg')
    for name in ('approved-reference.png', 'gsap.min.js', 'page-turn.mp3'):
        source = TEMPLATE / 'assets' / name
        dest = target / name
        if source.resolve() != dest.resolve():
            shutil.copy2(source, dest)
    for source in (TEMPLATE / 'assets/fonts').glob('*.ttf'):
        dest = target / 'fonts' / source.name
        dest.parent.mkdir(exist_ok=True)
        if source.resolve() != dest.resolve():
            shutil.copy2(source, dest)


def marked_text(text, sid, emphasis, focus):
    terms = sorted(set(emphasis) | {f['text'] for f in focus}, key=len, reverse=True)
    if not terms:
        return html.escape(text)
    pattern = re.compile('|'.join(re.escape(t) for t in terms))
    output, cursor = [], 0
    for match in pattern.finditer(text):
        output.append(html.escape(text[cursor:match.start()]))
        token = match.group()
        active = next((i for i, item in enumerate(focus) if item['text'] == token), None)
        escaped = html.escape(token)
        if token in emphasis:
            escaped = f'<strong>{escaped}</strong>'
        if active is not None:
            lead = ' lead-focus' if match.start() == 0 else ''
            if focus[active].get('flow'):
                lead += ' flow'
            output.append(f'<mark class="reading-mark{lead}" data-focus="{sid}-focus-{active}"><span class="reading-pointer" data-layout-ignore aria-hidden="true"></span><span class="reading-copy">{escaped}</span></mark>')
        else:
            output.append(escaped)
        cursor = match.end()
    output.append(html.escape(text[cursor:]))
    return ''.join(output)


def scene_html(sid, screen, duration, focus=None, visual=None, visual_size=(16, 9), layout_plan=None):
    adaptive = screen.get('adaptive')
    card = screen.get('card')
    if adaptive and (card or visual):
        raise ValueError('Adaptive, information cards and visual media are separate layouts')
    if adaptive and layout_plan is None:
        raise ValueError('Adaptive scenes require a measured layout plan')
    if card and visual:
        raise ValueError('Information cards and visual media are separate scene layouts')
    only_media = media_only(visual)
    paragraphs = [] if only_media else screen_body(screen)
    emphasis = screen.get('emphasis', [])
    focus = [] if only_media else screen.get('focus', []) if focus is None else focus
    if not all(isinstance(t, str) and t for t in emphasis):
        raise ValueError('emphasis must contain nonempty text')
    for item in ([] if card or adaptive else focus):
        if not item.get('text') or not any(item['text'] in p for p in paragraphs):
            raise ValueError('Each reading highlight must occur in one paragraph')
        if not 0 <= float(item['start']) < float(item.get('end', duration)) <= duration:
            raise ValueError('Reading highlight must fit the scene clock')
    prose = '' if card or adaptive else ''.join(f'<p>{marked_text(p, sid, emphasis, focus)}</p>' for p in paragraphs)
    source_image = ''
    media_class = ''
    if visual:
        layout = visual.get('layout', 'media-only')
        fit = visual.get('fit', 'contain')
        if layout not in ('media-only', 'split', 'focus') or fit not in ('contain', 'cover'):
            raise ValueError('Media layout must be media-only|split|focus, fit must be contain|cover')
        filename = visual['file']
        if not filename.startswith('assets/evidence/') or '..' in Path(filename).parts:
            raise ValueError('Use local assets/evidence media')
        kind = visual.get('type', 'video' if Path(filename).suffix.lower() in ('.mp4', '.webm', '.mov') else 'image')
        if kind not in ('image', 'video'):
            raise ValueError('Media type must be image|video')
        extensions = { 'image': ('.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'), 'video': ('.mp4', '.webm', '.mov') }
        if Path(filename).suffix.lower() not in extensions[kind]:
            raise ValueError('Media file extension must match its type')
        media_class = ' media-layout media-only' if only_media else f' media-layout media-{layout}'
        escaped_file = html.escape(filename, quote=True)
        label = html.escape(visual.get('caption', ''), quote=True)
        if kind == 'video':
            offset = float(visual.get('media_start', 0))
            if offset < 0:
                raise ValueError('Video media_start must be nonnegative')
            media = f'<video id="{sid}-visual" class="clip visual-media" src="{escaped_file}" data-start="0" data-duration="{duration}" data-media-start="{offset}" data-track-index="2" muted playsinline preload="auto" aria-label="{label}" style="object-fit:{fit}"></video>'
        else:
            media = f'<img id="{sid}-visual" class="clip visual-media" src="{escaped_file}" data-start="0" data-duration="{duration}" data-track-index="2" alt="{label}" style="object-fit:{fit}">'
        total_seconds = int(duration)
        total_time = f'{total_seconds // 60}:{total_seconds % 60:02d}'
        player_width, player_height = player_geometry(visual_size, layout, kind)
        if kind == 'image':
            source_image = f'''<figure class="media-figure paper-frame" style="width:{player_width}px;height:{player_height}px">
              {paper_outline(player_width, player_height, sid)}
              <div class="paper-stage">{media}</div>
            </figure>'''
        else:
            source_image = f'''<figure class="media-figure media-player" style="width:{player_width}px;height:{player_height}px">
          <div class="player-stage">{media}</div>
          <div class="player-controls" aria-hidden="true">
            <svg class="player-icon" viewBox="0 0 24 24"><path d="m7.6 4.5.6 15M15.8 4.9l-.3 14.8M9.2 5.2l.2 13.1M17.2 5.5l-.4 12.7"/></svg>
            <span class="player-time"><span class="player-elapsed">0:00</span><span class="player-time-divider"> / </span>{total_time}</span>
            <div class="player-track"><svg class="track-sketch" viewBox="0 0 1000 20" preserveAspectRatio="none"><path d="M2 7Q240 3 500 7T998 6L997 15Q700 18 490 14T3 15Z"/></svg><div class="player-progress"></div></div>
            <svg class="player-icon player-aux" viewBox="0 0 24 24"><path d="m11.3 4.8-5.5 4.5-3.2-.2.3 6.1 3.1-.3 5 4.3ZM16.2 9.1l5.4 6.3M21.8 9.2l-5.7 6.1"/></svg>
            <svg class="player-icon player-aux" viewBox="0 0 24 24"><path d="m8.2 3.3-5.1-.2.2 5M15.8 3.2l5.4.1-.4 5M21.1 15.8l-.2 5.1-5.3-.2M8.1 20.8l-5 .3.2-5.3"/></svg>
          </div>
          {player_outline(player_width, player_height)}
        </figure>'''
    style = (VIDEO / 'templates/bulletin.css').read_text(encoding='utf-8-sig')
    category = screen.get('category', '优惠观察')
    variables = html.escape(json.dumps([] if only_media else [
        {'id': 'title', 'type': 'string', 'label': '标题', 'default': screen['title']},
        {'id': 'category', 'type': 'string', 'label': '栏目', 'default': category},
    ], ensure_ascii=False), quote=True)
    heading = '' if only_media else f'''<div class="story-heading"><span class="category"><span class="category-word" data-var-text="category">{html.escape(category)}</span></span><span class="heading-divider"></span><h1 data-var-text="title">{html.escape(screen['title'])}</h1><svg class="title-sparks" viewBox="0 0 75 75" aria-hidden="true"><path d="M20 27L28 9M38 38L54 23M45 56L67 52"/></svg></div>'''
    prose_block = '' if only_media else f'<div class="prose">{prose}</div>'
    tweens = []
    if adaptive:
        from adaptive import adaptive_markup, TEMPLATE as ADAPTIVE
        heading,source_image,adaptive_tweens=adaptive_markup(sid,screen,duration,focus,layout_plan)
        style += '\n' + (ADAPTIVE/'adaptive.css').read_text(encoding='utf-8')
        media_class=' adaptive-layout'
        prose_block=''
        tweens.extend(adaptive_tweens)
    if card:
        from info_cards import STYLE, card_markup
        source_image, card_tweens = card_markup(card, focus, duration, sid=sid)
        style += '\n' + STYLE.read_text(encoding='utf-8')
        media_class = ' card-layout'
        prose_block = ''
        tweens.extend(card_tweens)
    if visual and kind == 'video':
        tweens.append(f"tl.fromTo('.player-progress',{{scaleX:0}},{{scaleX:1,duration:{float(duration)},ease:'none'}},0);")
        for second in range(1, int(duration) + 1):
            clock = f'{second // 60}:{second % 60:02d}'
            tweens.append(f"tl.set('.player-elapsed',{{textContent:'{clock}'}},{second});")
    if screen.get('page_transition'):
        tweens.append("tl.fromTo('.article',{y:18,opacity:.35},{y:0,opacity:1,duration:.28,ease:'power3.out'},0);")
    for i, item in enumerate([] if card or adaptive else focus):
        selector = f'[data-focus="{sid}-focus-{i}"]'
        tweens.append(f'tl.set(\'{selector}\',{{"--reading-opacity":1}},{float(item["start"])});')
        end = float(item.get('end', duration))
        if end < duration:
            tweens.append(f'tl.set(\'{selector}\',{{"--reading-opacity":0}},{end});')
    layout = read(TEMPLATE / 'layout.json')
    sizing = f'--body-size:{layout["font_size"]}px;--body-line:{layout["line_height"]}px;--body-gap:{layout["paragraph_gap"]}px;--body-spacing:{layout["letter_spacing"]}px;--body-height:{layout["body_height"]}px'
    return f'''<template><style>{style}</style>
<div id="root" style="{sizing}" data-composition-id="{sid}" data-composition-variables='{variables}' data-width="1920" data-height="1080">
  <div class="desktop"></div>
  <div class="terminal-window">
    <div class="titlebar"><div class="traffic" aria-hidden="true"><i></i><i></i><i></i></div><span class="filename">{html.escape(screen.get('filename', 'yangmao-daily.md'))}</span><div class="brand-art" role="img" aria-label="羊毛团日报"></div></div>
    {heading}
    <div class="article{media_class}" data-hold>{prose_block}{source_image}</div>
  </div>
</div>
<script>
const tl=gsap.timeline({{paused:true}});
{''.join(tweens)}
window.__timelines=window.__timelines||{{}};
window.__timelines['{sid}']=tl;
</script></template>'''


def template_preview(variant='text'):
    if variant == 'adaptive':
        from adaptive_preview import template_preview as adaptive_preview
        return adaptive_preview()
    if variant == 'cards':
        from card_preview import template_preview as cards_preview
        return cards_preview()
    if variant == 'media':
        return media_template_preview()
    data = read(TEMPLATE / 'content.json')
    duration = data['duration']
    prepare_assets(TEMPLATE)
    (TEMPLATE / 'compositions').mkdir(exist_ok=True)
    (TEMPLATE / 'compositions/terminal.html').write_text(scene_html('terminal', data, duration), encoding='utf-8')
    style = (VIDEO / 'templates/bulletin.css').read_text(encoding='utf-8-sig')
    document = f'''<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>羊毛团日报 · 终端模板</title><style>{style}body{{margin:0}}</style><script src="assets/gsap.min.js"></script></head><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="{duration}" data-width="1920" data-height="1080"><div id="terminal" class="clip" data-composition-id="terminal" data-composition-src="compositions/terminal.html" data-start="0" data-duration="{duration}" data-width="1920" data-height="1080" data-track-index="1" data-track-kind="graphics"></div></div>
<script>window.__timelines=window.__timelines||{{}};window.__timelines.main=gsap.timeline({{paused:true}});</script></body></html>'''
    (TEMPLATE / 'index.html').write_text(document, encoding='utf-8')
    return TEMPLATE


def media_template_preview():
    target = VIDEO / 'templates/terminal-media'
    data = read(target / 'content.json')
    prepare_assets(target)
    shutil.copy2(VIDEO / 'hyperframes.json', target / 'hyperframes.json')
    (target / 'compositions').mkdir(exist_ok=True)
    hosts, captions, offset = [], [], 0
    for item in data['scenes']:
        sid, duration = item['id'], item['duration']
        if not re.fullmatch('[a-z][a-z0-9-]*', sid):
            raise ValueError('Invalid media scene ID')
        dimensions = media_dimensions(target / item['visual']['file'])
        (target / f'compositions/{sid}.html').write_text(scene_html(sid, item['screen'], duration, visual=item['visual'], visual_size=dimensions), encoding='utf-8')
        hosts.append(f'<div id="{sid}" class="clip" data-composition-id="{sid}" data-composition-src="compositions/{sid}.html" data-start="{offset}" data-duration="{duration}" data-width="1920" data-height="1080" data-track-index="1" data-track-kind="graphics"></div>')
        for i, line in enumerate(item.get('preview_captions', [])):
            start, end = offset + line['start'], offset + line['end']
            captions.append(f'<div id="{sid}-caption-{i}" class="clip caption" data-start="{start}" data-duration="{end-start}" data-track-index="3" data-track-kind="captions"><span>{html.escape(line["text"])}</span></div>')
        offset += duration
    style = (VIDEO / 'templates/bulletin.css').read_text(encoding='utf-8')
    document = f'''<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>羊毛团 · 图像与视频正文模板</title><style>{style}body{{margin:0}}</style><script src="assets/gsap.min.js"></script></head><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="{offset}" data-width="1920" data-height="1080">{''.join(hosts)}{''.join(captions)}</div>
<script>window.__timelines=window.__timelines||{{}};window.__timelines.main=gsap.timeline({{paused:true}});</script></body></html>'''
    (target / 'index.html').write_text(document, encoding='utf-8')
    return target
