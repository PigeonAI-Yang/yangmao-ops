"""Yangmao's editable 16:9 editorial newsroom compositions."""
import html
import hashlib
import json
import re
import shutil
from pathlib import Path
from common import VIDEO, FORMAT, caption_texts, chars, digest, read, require_voice, run, write
from terminal import prepare_assets, scene_html, screen_body, media_only, media_dimensions
from audio_mix import page_turn_events, effect_elements
from info_cards import aligned_beats, validate_card, prepare_card_assets, card_input_hashes, registered_brand, STYLE
from adaptive import validate_adaptive, layout_plan, aligned_focus, LayoutError, prepare_adaptive_assets, adaptive_inputs


def scene_plan(data, timing):
    if data.get('mode') == 'article':
        from pagination import article_scenes
        return article_scenes(data, timing)
    segments = [(s['id'],s) for s in data['scenes']] if data.get('mode')=='explainer' else [('intro', data['intro'])] + [(s['id'], s) for s in data['stories']] + [('advert', data['advert'])]
    characters = timing['characters']
    starts, offset, ranges = [], 0, []
    for sid, segment in segments:
        spoken = chars(segment['narration'])
        if characters[offset:offset + len(spoken)] != spoken:
            raise ValueError(f'{sid}: segment does not match the aligned narration')
        starts.append(0 if offset == 0 else timing['character_starts'][offset])
        ranges.append([offset, offset + len(spoken)])
        offset += len(spoken)
    if offset != len(characters):
        raise ValueError('Scenes must cover all spoken text')
    scenes = []
    for (sid, segment), start, end, char_range in zip(segments, starts, starts[1:] + [timing['duration']], ranges):
        if end - start < 2:
            raise ValueError(f'{sid}: less than 2 seconds; adjust script or measured boundaries')
        scenes.append({'id': sid, 'start': round(start, 4), 'duration': round(end - start, 4), 'screen': segment['screen'],
                       'kind': segment.get('kind', 'explainer' if data.get('mode')=='explainer' else sid), 'source': segment.get('source'), 'visual': segment.get('visual')})
        if 'adaptive' in segment['screen']:
            if segment.get('visual') or segment['screen'].get('card'):
                raise ValueError('Adaptive, card and visual media are separate scene layouts')
            validate_adaptive(segment['screen']['adaptive'],segment['narration'])
            scenes[-1]['character_range']=char_range
        if 'card' in segment['screen']:
            if segment.get('visual'):
                raise ValueError('Information cards cannot also use visual media')
            validate_card(segment['screen']['card'], segment['narration'])
            scenes[-1]['character_range'] = char_range
    return scenes


def reading_focus(scene, timing):
    if 'adaptive' in scene['screen']:
        return aligned_focus(scene,timing)
    if 'card' in scene['screen']:
        return aligned_beats(scene, timing)
    if media_only(scene.get('visual')):
        return []
    screen = scene['screen']
    body = '\n'.join(screen_body(screen))
    requested = screen.get('focus')
    if requested is None:
        text = screen.get('highlight')
        requested = [{'text': text}] if text and text in body else []
    output = []
    for item in requested:
        mark = dict(item)
        cue = chars(mark.get('cue', mark['text']))
        if 'start' not in mark:
            start_index = next((i for i, t in enumerate(timing['character_starts']) if t >= scene['start'] - .02), 0)
            index = timing['characters'].find(cue, start_index)
            stamp = timing['character_starts'][index] if index >= 0 else None
            if stamp is not None and scene['start'] - .02 <= stamp < scene['start'] + scene['duration']:
                mark['start'] = round(max(0, stamp - scene['start']), 4)
            elif mark.get('cue'):
                raise ValueError('Reading cue does not occur in this scene narration')
            else:
                mark['start'] = 0
        output.append(mark)
    output.sort(key=lambda mark: mark['start'])
    for i, mark in enumerate(output):
        mark.setdefault('end', output[i + 1]['start'] if i + 1 < len(output) else scene['duration'])
    return output


def srt_time(seconds):
    ms = round(seconds * 1000)
    hours, ms = divmod(ms, 3600000)
    minutes, ms = divmod(ms, 60000)
    secs, ms = divmod(ms, 1000)
    return f'{hours:02}:{minutes:02}:{secs:02},{ms:03}'


def build(root, data, timing):
    if data.get('fixture') or timing.get('origin') == 'silent_template_fixture':
        raise ValueError('Silent template fixtures cannot enter the production build')
    voice = require_voice(root, data)
    return _build(root, data, timing, voice)


def build_template(root, data, timing):
    allowed={(VIDEO/'templates/info-cards').resolve(),(VIDEO/'templates/adaptive-preview-v1').resolve()}
    if root.resolve() not in allowed or data.get('fixture') is not True or timing.get('origin') != 'silent_template_fixture':
        raise ValueError('Silent card fixtures belong only in video/templates/info-cards')
    return _build(root, data, timing, None)


def _build(root, data, timing, voice):
    scenes = scene_plan(data, timing)
    categories={'intro':'摘要','deal':'优惠观察','news':'AI新闻','advert':'羊毛团','article':'省钱指南','explainer':'讲解'}
    plans={};failures={}
    for scene in scenes:
        if 'adaptive' in scene['screen']:
            try:
                opening_summary = scene['kind']=='intro'
                plans[scene['id']]=layout_plan({'category':categories[scene['kind']],**scene['screen']},root,opening_summary=opening_summary)
                plans[scene['id']]['brands']=[registered_brand(b['icon'])[0] for b in scene['screen']['adaptive'].get('brands',[]) if b.get('icon')]
                plan=plans[scene['id']]
                character=scene['screen']['adaptive'].get('character')
                focus=reading_focus(scene,timing)
                if character and plan['character'] and character.get('beat'):
                    stamp=next(b['start'] for b in focus if b['id']==character['beat'])
                    if stamp>0:
                        before={**scene['screen'],'adaptive':dict(scene['screen']['adaptive'])}
                        before['adaptive'].pop('character')
                        used={i.get('beat') for i in before['adaptive'].get('items',[])}|{before['adaptive'].get('lead_beat')}
                        before['adaptive']['beats']=[b for b in before['adaptive'].get('beats',[]) if b['id'] in used]
                        plan['pre_character']=layout_plan({'category':categories[scene['kind']],**before},root,opening_summary=opening_summary)
                        plan['character_starts_at']=stamp
            except LayoutError as error:
                failures[scene['id']]=error.report
    if plans or failures:
        write(root/'adaptive-layout.json',{'status':'failed' if failures else 'fit','scenes':{**plans,**failures},'clock_origin':timing.get('origin','aligned_voice')})
    if failures:
        raise LayoutError('adaptive_build_blocked','Adaptive layout failed; inspect adaptive-layout.json and split/rewrite the failed scene',scenes=failures)
    profile = read(FORMAT)
    width, height = profile['width'], profile['height']
    (root / 'compositions').mkdir(exist_ok=True)
    prepare_assets(root)
    prepare_adaptive_assets(root,[s['screen'] for s in scenes if 'adaptive' in s['screen']])
    prepare_card_assets(root, [s['screen']['card'] for s in scenes if 'card' in s['screen']])
    shutil.copy2(VIDEO / 'hyperframes.json', root / 'hyperframes.json')
    style = (VIDEO / 'templates/bulletin.css').read_text(encoding='utf-8')
    hosts = []
    escape = html.escape
    for scene in scenes:
        sid, screen = scene['id'], scene['screen']
        if not re.fullmatch('[a-z][a-z0-9-]*', sid):
            raise ValueError('Scene IDs must match [a-z][a-z0-9-]*')
        visual = scene.get('visual')
        dimensions = (16, 9)
        if visual:
            asset = (root / visual['file']).resolve()
            if not asset.is_relative_to((root / 'assets/evidence').resolve()) or not asset.is_file():
                raise ValueError(f'{sid}: use existing local image/video beneath assets/evidence/')
            dimensions = media_dimensions(asset)
            if visual.get('type') == 'video' or asset.suffix.lower() in ('.mp4', '.webm', '.mov'):
                metadata = json.loads(run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', asset], capture_output=True, text=True).stdout)
                if not any(s['codec_type'] == 'video' for s in metadata['streams']) or float(metadata['format']['duration']) + .02 < float(visual.get('media_start', 0)) + scene['duration']:
                    raise ValueError(f'{sid}: video must cover the scene; choose a longer asset or split visuals on the locked master clock')
        focus = reading_focus(scene, timing)
        if 'card' in screen:
            scene['card_beats'] = focus
        if 'adaptive' in screen:
            scene['adaptive_beats']=focus
        category = categories[scene['kind']]
        authored_screen={'filename':'yangmao-explainer.md',**screen} if data.get('mode')=='explainer' else screen
        page = scene_html(sid, {'category': category, **authored_screen}, scene['duration'], focus=focus, visual=visual, visual_size=dimensions,layout_plan=plans.get(sid))
        (root / f'compositions/{sid}.html').write_text(page, encoding='utf-8')
        hosts.append(f'<div id="{sid}" class="clip" data-composition-id="{sid}" data-composition-src="compositions/{sid}.html" data-start="{scene["start"]}" data-duration="{scene["duration"]}" data-width="{width}" data-height="{height}" data-track-index="1" data-track-kind="graphics"></div>')
    texts = data.get('caption_display', caption_texts(data))
    captions, srt = [], []
    for i, (caption, text) in enumerate(zip(timing['captions'], texts)):
        start, end = caption['start'], caption['start'] + caption['duration']
        captions.append(f'<div id="caption-{i}" class="clip caption" data-start="{start}" data-duration="{caption["duration"]}" data-track-index="3" data-track-kind="captions"><span>{escape(text)}</span></div>')
        srt.append(f'{i + 1}\n{srt_time(start)} --> {srt_time(end)}\n{text}\n')
    duration = timing['duration']
    events = page_turn_events(scenes) if voice else []
    audio = f'<audio id="master-voice" class="clip" src="{escape(voice["audio_src"], quote=True)}" data-start="0" data-duration="{duration}" data-track-index="2" data-volume="1"></audio>{effect_elements(events)}' if voice else ''
    label='羊毛团 讲解' if data.get('mode')=='explainer' else '羊毛团日报'
    document = f'''<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>{label}</title>
<style>{style}body{{margin:0}}#root{{overflow:hidden}}</style>
<script src="assets/gsap.min.js"></script></head><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="{duration}" data-width="{width}" data-height="{height}">{''.join(hosts)}{''.join(captions)}
{audio}</div>
<script>window.__timelines = window.__timelines || {{}};window.__timelines.main = gsap.timeline({{paused:true}});</script>
</body></html>'''
    (root / 'index.html').write_text(document, encoding='utf-8')
    (root / 'captions.srt').write_text('\n'.join(srt), encoding='utf-8')
    write(root / 'scene-timing.json', {'duration': duration, 'scenes': scenes, 'clock_origin': timing.get('origin', 'aligned_voice')})
    write(root / 'audio-mix.json', {'master_gain': 1, 'events': events, 'tempo_processing_at_mix': False})
    authored=data.get('scenes',[]) if data.get('mode')=='explainer' else data.get('stories',[])
    write(root / 'semantic-check.json', {'status': 'pending_review', 'claims': {s['id']: s.get('claims',[]) for s in authored},
                                       'advert_spoken': data.get('advert', {}).get('narration'), 'advert_visible': data.get('advert', {}).get('screen'),
                                       'note': 'Authored text correspondence only; review the actual encoded frames and sound.'})
    return scenes


def build_inputs(root):
    return {'episode': digest(root / 'episode.json'), 'timings': digest(root / 'timings.json'),
            'template': digest(VIDEO / 'templates/bulletin.css'), 'builder': digest(Path(__file__)),
            'profile': digest(VIDEO / 'voice-profile.json'), 'format': digest(FORMAT),
            'terminal_renderer': digest(Path(__file__).with_name('terminal.py')),
            'card_renderer': digest(Path(__file__).with_name('info_cards.py')), 'card_style': digest(STYLE),
            'card_assets': card_input_hashes(read(root / 'episode.json')),
            'adaptive':adaptive_inputs(read(root/'episode.json'),root),
            'pagination': digest(Path(__file__).with_name('pagination.py')), 'layout': digest(VIDEO / 'templates/terminal/layout.json'),
            'audio_renderer': digest(Path(__file__).with_name('audio_mix.py')), 'audio_profile': digest(VIDEO / 'templates/terminal/audio-profile.json'),
            'terminal_assets': digest({p.name: digest(p) for p in sorted((VIDEO / 'templates/terminal/assets').rglob('*')) if p.is_file()})}


def build_files(root):
    paths = [root / name for name in ('index.html', 'captions.srt', 'scene-timing.json', 'semantic-check.json', 'audio-mix.json', 'hyperframes.json', 'brand-assets.json','adaptive-layout.json')]
    paths += sorted((root / 'compositions').glob('*.html')) + sorted((root / 'assets').rglob('*'))
    return {p.relative_to(root).as_posix(): generated_digest(p) for p in paths if p.is_file()}


def generated_digest(path):
    raw = path.read_bytes()
    if path.suffix == '.html':
        # HyperFrames preview stamps editor IDs without changing the picture.
        raw = re.sub(rb'\sdata-hf-id="[^"]*"', b'', raw)
    return hashlib.sha256(raw).hexdigest()
