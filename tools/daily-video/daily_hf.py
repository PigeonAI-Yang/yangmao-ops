"""Build the dated daily review and production from the same native HF compositions."""
import html
import json
import math
import re
import shutil
import tempfile
import warnings
from pathlib import Path
from collections import Counter
from xml.etree import ElementTree
from adaptive import (LEVELS, SETS, LayoutError, character_geometry, layout_plan,
                      prepare_adaptive_assets, rect, shift_character, validate_adaptive)
from audio_mix import effect_elements
from common import VIDEO, ROOT, caption_texts, chars, digest, episode_path, read, run, write
from daily_body import BODY_MEDIA, BODY_SLOTS, EDITORIAL, body_slots, editorial_slots, resolve_beats
from info_cards import CONSERVATIVE_STICKERS, STICKER_FILES, validate_card, prepare_card_assets, aligned_beats
from picture import srt_time
from terminal import media_dimensions, prepare_assets, scene_html

BASE = VIDEO / 'templates/daily-accepted-v1'
CONSERVATIVE_POSES = ROOT / 'brand/miejiang/drafts/conservative-template-poses-v1'
OPENING_POSES = {
    'animated/miejiang-opener-v1/assets/miejiang-hug-empty.png': 'miejiang-hug-empty.png',
    'animated/miejiang-opener-v1/assets/miejiang-bow.png': 'miejiang-bow.png',
    'animated/section-transition-v1/layers/miejiang-push.png': 'miejiang-push.png',
    'animated/section-transition-news-to-promo-v1/layers/miejiang-push.png': 'miejiang-push.png',
}
SECTION_TRANSITIONS = {'savings-to-news', 'news-to-site'}
PROMO_ART = 'assets/animated/section-transition-news-to-promo-v1/frames/02-promo-cover-torn.png'
HANT_PROMO_ART = PROMO_ART.replace('.png', '-zh-hant.png')
HANT_COPY = {
    'lang="zh-CN"': 'lang="zh-Hant"',
    '羊毛团日报': '羊毛團日報', '羊毛团': '羊毛團', '日报': '日報',
    '省钱情报': '省錢情報', '重大资讯': '重大資訊', '资讯': '資訊',
    '网站': '網站', '订阅优惠': '訂閱優惠', '省钱工具': '省錢工具', '钱工具': '錢工具',
    '优惠观察': '優惠觀察', '优惠': '優惠', '省钱': '省錢',
    '标题': '標題', '栏目': '欄目', '咩酱介绍': '咩醬介紹', '咩酱双手虚抱': '咩醬雙手虛抱',
    '咩酱鞠躬': '咩醬鞠躬', '咩酱': '咩醬',
    '画有': '畫有', '黄黑外框内的撕纸插画': '黃黑外框內的撕紙插畫',
    '标准 API': '標準 API', '原图全幅': '原圖全幅',
    '原图局部放大': '原圖局部放大', '综合分': '綜合分',
    '模型与档位': '模型與檔位', '榜单节选 · 按原榜顺序显示': '榜單節選 · 按原榜順序顯示',
    PROMO_ART: HANT_PROMO_ART,
}
HANT_PATTERN = re.compile('|'.join(re.escape(k) for k in sorted(HANT_COPY, key=len, reverse=True)))


def daily_locale(data):
    locale = data.get('locale', 'zh-CN')
    if locale not in ('zh-CN', 'zh-Hant'):
        raise ValueError(f'Unsupported daily locale: {locale}')
    return locale


def fixed_copy(markup, locale):
    if locale == 'zh-Hant':
        return HANT_PATTERN.sub(lambda match: HANT_COPY[match[0]], markup)
    return markup

CARD_PRESENTER = CONSERVATIVE_POSES / 'batch-4/05-lean-in-present.png'
CARD_PRESENTER_ASSET = 'assets/miejiang/daily-card-presenter.png'
CARD_PRESENTER_GAP = 64
CARD_PRESENTER_MIN_WIDTH = 560
SLOTS = {
    'summary': {'highlights'}, 'closing': set(),
    'text': {'title','category','body','beats'},
    'list': {'title','category','items','lead','sticker','beats'},
    'choices': {'title','category','items','lead','sticker','beats'},
    'pricing': {'title','category','card'}, 'image': {'file','usage','license_evidence'},
    'video': {'file','usage','license_evidence','source_in','source_out'},
    **BODY_SLOTS,
}
def verify_sources():
    for name, expected in read(BASE/'source-lock.json')['files'].items():
        if digest(ROOT/name)!=expected:
            raise ValueError(f'Approved template source changed: {name}; obtain template approval before use')

def fields(obj, allowed):
    if not isinstance(obj, dict) or set(obj)-set(allowed):
        raise ValueError(f'Unsupported template field(s): {set(obj)-set(allowed) if isinstance(obj,dict) else obj}; request style approval')

def native(name, values=None):
    s=(BASE/'compositions'/f'{name}.html').read_text(encoding='utf-8')
    values=values or {}
    if name == 'opening-animation' or name in SECTION_TRANSITIONS:
        values = {**values, 'paper_style': (BASE/'paper-wipe.css').read_text(encoding='utf-8')}
    if name in SECTION_TRANSITIONS:
        paper = '<i class="daily-paper-ink"></i><i class="daily-paper-gold"></i>'
        values.update(
            paper_wake=f'<div class="section-paper section-paper-wake" aria-hidden="true">{paper}</div>',
            paper_tail=f'<div id="{name}-paper-tail" class="section-paper section-paper-tail" aria-hidden="true">{paper}</div>',
            paper_exit=-2520,
        )
    if set(re.findall(r'\{\{(\w+)\}\}',s)) != set(values): raise ValueError(f'{name}: template slots changed')
    return re.sub(r'\{\{(\w+)\}\}',lambda m:str(values[m[1]]),s)

def shot_plan(path,data):
    plan=read(path)
    fields(plan,{'template_set','shots'})
    if plan['template_set']!=BASE.name:raise ValueError('Unknown template set; request station-owner approval')
    segments=dict([('intro',data['intro']),*((s['id'],s) for s in data['stories']),('advert',data['advert'])])
    shots=plan['shots']; seen=set()
    if not shots or list(dict.fromkeys(s['segment'] for s in shots))!=list(segments):
        raise ValueError('Shots must cover the complete episode in order')
    if shots[0]['template']!='summary' or shots[-1]['template']!='closing':raise ValueError('Use the approved summary and closing')
    for s in shots:
        kind=s.get('template')
        if kind not in SLOTS:raise ValueError(f'Unapproved template: {kind}; apply to station owner')
        fields(s,SLOTS[kind]|{'id','segment','cue','template'})
        if not re.fullmatch(r'[a-z][a-z0-9-]{0,63}',s['id']) or s['id'] in seen:raise ValueError('Invalid or duplicate shot id')
        seen.add(s['id'])
        if (kind=='summary')!=(s['segment']=='intro') or (kind=='closing')!=(s['segment']=='advert'):raise ValueError('Invalid intro/closing binding')
        if kind == 'miejiang-paper' and s.get('sticker') not in STICKER_FILES:
            raise ValueError('Choose an approved full-body Miejiang sticker')
        if kind in ('choices','list'):
            for i in s['items']:
                fields(i,{'id','title','body'})
                if not re.fullmatch(r'[a-z][a-z0-9-]*',i['id']):raise ValueError('Invalid item id')
            if 'sticker' in s and not re.fullmatch(r'[\w-]+\.png',s['sticker']):raise ValueError('Invalid sticker')
        if kind=='pricing':
            card=s['card'];fields(card,{'type','brands','model','beats','rates','deadline','terms','mascot'})
            if card['type']!='pricing':raise ValueError('Unapproved card layout')
            for b in card['brands']:fields(b,{'label'})
            for rate in card['rates']:fields(rate,{'kind','label','amount','currency','unit','beat'})
            if 'deadline' in card:fields(card['deadline'],{'label','text','beat'})
            if 'mascot' in card:fields(card['mascot'],{'file','beat'})
            validate_card(card,segments[s['segment']]['narration'])
    return shots,segments

def section_transitions(data):
    first=data['stories'][0]['id']
    news=next((s['id'] for s in data['stories'] if s['kind']=='news'),None)
    return [(key,seg,src,label) for key,seg,src,label in [
        ('summary-to-body',first,'savings-to-news','省钱情报'),
        ('savings-to-news',news,'savings-to-news',None),
        ('news-to-site','advert','news-to-site',None)]
        if seg is not None and not (seg==first and key=='savings-to-news')]

def clock_for_review(data):
    # An unvoiced timing estimate is never accepted by the production build.
    text=chars(data['narration']); welcome=len(chars(data['captions'][0]))
    targets={seg:key for key,seg,_,_ in section_transitions(data)}
    pauses=[]; starts=[]; pos=0; extra=0
    segments=[('intro',data['intro']),*((s['id'],s) for s in data['stories']),('advert',data['advert'])]
    for seg, item in segments:
        if seg in targets:
            start=pos/4.8+.5+extra
            pauses.append(dict(id=targets[seg],segment=seg,start=start,end=start+1.5))
            extra+=1.5
        end=pos+len(chars(item['narration']))
        starts.extend(i/4.8+(.5 if i>=welcome else 0)+extra for i in range(pos,end))
        pos=end
    duration=len(text)/4.8+.5+extra
    caps=[]; pos=0
    for line in data['captions']:
        n=len(chars(line));caps.append({'start':starts[pos],'duration':n/4.8});pos+=n
    return dict(characters=text,character_starts=starts,duration=duration,captions=caps,section_transition_pauses=pauses)

def dual_card_layout(screen, out):
    # Measure at the approved type sizes with the entire text area available.
    spec = validate_adaptive(screen['adaptive'])
    text_spec = dict(spec)
    text_spec.pop('character', None)
    try:
        plan = layout_plan({**screen, 'adaptive': text_spec}, out, _levels=LEVELS[:1], fixed_card_type=True)
    except LayoutError as error:
        if error.report['code'] == 'scene_capacity':
            warnings.warn('dual-card 固定字号容量不足，改用自适应版面供人工审阅', RuntimeWarning, stacklevel=2)
            try:
                return layout_plan({**screen, 'adaptive': text_spec}, out, _levels=LEVELS)
            except LayoutError:
                raise LayoutError('daily_card_capacity',
                                  '自适应版面仍无法容纳内容；请人工拆镜或调整内容') from error
        raise

    area = plan['content_area']
    panels = plan['panels']
    padding = panels[0]['padding']

    def needed_width(block):
        if any(p['line_count'] > 1 for p in block['paragraphs']):
            return block['width']
        return math.ceil(max(block['measured_widths'])) + 2

    card_blocks = [block for block in plan['blocks'] if block['key'] != 'lead']
    card_width = min(area['width'], max(map(needed_width, card_blocks)) + 2 * padding)
    columns = plan['columns']
    offsets = {}
    for i, panel in enumerate(panels):
        x = area['x'] + (i % columns) * (card_width + plan['gap'])
        offsets[round(panel['x'] + padding, 3)] = round(x - panel['x'], 3)
        panel['x'] = round(x, 3)
        panel['width'] = card_width
    for block in card_blocks:
        block['x'] = round(block['x'] + offsets[block['x']], 3)
        block['width'] = card_width - 2 * padding

    card_span = columns * card_width + (columns - 1) * plan['gap']
    occupied = max([card_span, *[needed_width(b) for b in plan['blocks'] if b['key'] == 'lead']])
    spare = area['width'] - occupied
    if spare < CARD_PRESENTER_GAP + CARD_PRESENTER_MIN_WIDTH:
        return plan

    right_slot = spare - CARD_PRESENTER_GAP
    center_x = area['x'] + occupied + CARD_PRESENTER_GAP + right_slot / 2
    center_y = (panels[0]['y'] + max(p['y'] + p['height'] for p in panels)) / 2
    if sticker := spec.get('character'):
        character = character_geometry(sticker)
        box = character['image_box']
        if box['width'] <= right_slot:
            top = max(area['y'], min(center_y - box['height'] / 2, area['y'] + area['height'] - box['height']))
            shift_character(character, center_x - box['width'] / 2 - box['x'], top - box['y'])
            plan['character'] = character
    else:
        w, h = media_dimensions(CARD_PRESENTER)
        width = min(700, right_slot, 527 * w / h)
        if width >= CARD_PRESENTER_MIN_WIDTH:
            height = width * h / w
            top = max(area['y'], min(center_y - height / 2, area['y'] + area['height'] - height))
            plan['character'] = {'asset': CARD_PRESENTER_ASSET, 'backdrop': False,
                                 'image_box': rect(center_x - width / 2, top, width, height)}
            shutil.copyfile(CARD_PRESENTER, out / CARD_PRESENTER_ASSET)
    return plan

def compile_project(out,path,data,clock,voice=None):
    verify_sources()
    shots,segments=shot_plan(path,data)
    locale=daily_locale(data)
    media_files={}
    for s in shots:
        kind=s['template']
        if kind not in BODY_MEDIA | {'image','video'}:continue
        f=(path.parent/s['file']).resolve()
        suffixes=('.mp4','.mov','.webm') if kind=='video' else ('.png','.jpg','.jpeg','.webp')
        if not f.is_relative_to(path.parent.resolve()) or not f.is_file() or f.suffix.lower() not in suffixes or s.get('usage') not in ('cleared','review_only'):
            raise ValueError(f'Use an identified local {kind} and record its usage')
        evidence=s.get('license_evidence')
        if voice and (s['usage']!='cleared' or not isinstance(evidence,str) or not evidence.strip()):
            raise ValueError(f"{s['id']}: {kind} for internal review only; record rights or replace it and review again")
        media_files[s['id']]=f
        if kind=='video':
            if voice and (not voice.get('audio_sha256') or clock.get('audio_sha256')!=voice['audio_sha256']):
                raise ValueError('Video production requires the aligned master clock')
            a,b=s.get('source_in'),s.get('source_out')
            if not all(type(x) in (int,float) and math.isfinite(x) for x in (a,b)) or not 0<=a<b:
                raise ValueError('Specify finite video source_in < source_out in seconds')
            probe=json.loads(run(['ffprobe','-v','error','-select_streams','v:0','-show_entries','stream=duration:stream_tags=DURATION','-of','json',f],capture_output=True,text=True).stdout)
            stream=next(iter(probe['streams']),{})
            span=stream.get('duration')
            if span in (None,'N/A'):
                stamp=stream.get('tags',{}).get('DURATION','')
                span=sum(float(n)*60**i for i,n in enumerate(reversed(stamp.split(':')))) if stamp else 0
            if b>float(span)+0.000001:raise ValueError('Video source_out exceeds the video stream')
    out.mkdir(parents=True,exist_ok=True); (out/'compositions').mkdir(exist_ok=True)
    prepare_assets(out);shutil.copytree(BASE/'assets',out/'assets',dirs_exist_ok=True)
    for target, filename in OPENING_POSES.items():
        shutil.copyfile(CONSERVATIVE_POSES / 'batch-1' / filename, out / 'assets' / target)
    shutil.copyfile(CONSERVATIVE_POSES / 'batch-5/intro-presenter.png', out / 'assets/miejiang/intro-presenter.png')
    shutil.copyfile(CONSERVATIVE_STICKERS / 'adult/08-goodbye.png', out / 'assets/miejiang/standard/08-goodbye.png')
    promotion_art = HANT_PROMO_ART if locale == 'zh-Hant' else PROMO_ART
    shutil.copyfile(CONSERVATIVE_POSES / 'batch-6' / Path(promotion_art).name, out / promotion_art)
    shutil.copyfile(VIDEO/'hyperframes.json',out/'hyperframes.json')
    offsets={};pos=0
    for key,seg in segments.items():offsets[key]=pos;pos+=len(chars(seg['narration']))
    if ''.join(chars(s['narration']) for s in segments.values())!=clock['characters']:raise ValueError('Narration and timeline differ')
    def at(seg,phrase):
        txt=chars(segments[seg]['narration']); cue=chars(phrase)
        if cue and txt.count(cue)!=1: raise ValueError(f'Ambiguous or missing cue: {seg}/{phrase}')
        return clock['character_starts'][offsets[seg]+txt.index(cue)] if cue or offsets[seg] else 0
    duration=clock['duration']
    transitions=section_transitions(data)
    pauses=(voice if voice else clock).get('section_transition_pauses',[])
    holds={}
    if pauses:
        expected=[(key,seg) for key,seg,_,_ in transitions]
        if ([(p['id'],p['segment']) for p in pauses]!=expected
                or (voice and voice['audio_sha256']!=clock.get('audio_sha256'))):
            raise ValueError('Section pauses must match the transitions and the final aligned voice')
        for p in pauses:
            start,end=p['start'],p['end']
            if not (.44<=start<end<duration and abs(end-start-1.5)<.00001 and start<=at(p['segment'],'')<=end+.75):
                raise ValueError(f"{p['id']}: no verified 1.5s pause at the section boundary")
            motion=start-.44
            holds[p['segment']]={**p,'mount':motion,'push':motion+.52,'switch':motion+1.4,'clear':motion+1.83}
    starts=[holds[s['segment']]['switch'] if not s['cue'] and s['segment'] in holds else at(s['segment'],s['cue']) for s in shots]
    if any(a>=b for a,b in zip(starts,starts[1:]+[duration])):raise ValueError('Shot cues must be in spoken order')
    if any(s['cue'] and (i==0 or s['segment']!=shots[i-1]['segment']) for i,s in enumerate(shots)):raise ValueError('First shot of each segment must start at its boundary')
    hosts=[];scenes=[];events=[]
    def mount(key,frag,start,length,overlay=False):
        (out/'compositions'/f'{key}.html').write_text(fixed_copy(frag,locale),encoding='utf-8')
        extra=' style="position:absolute;inset:0;z-index:20" data-layout-allow-overlap data-layout-allow-overflow' if overlay else ''
        hosts.append(f'<div id="{key}" class="clip"{extra} data-composition-id="{key}" data-composition-src="compositions/{key}.html" data-start="{start:.6f}" data-duration="{length:.6f}" data-width="1920" data-height="1080" data-track-index="{4 if overlay else 1}"></div>')
        scenes.append(dict(id=key,start=start,duration=length))
    def copy_media(shot_id,key):
        source=media_files[shot_id]
        asset='assets/evidence/'+key+source.suffix.lower()
        (out/asset).parent.mkdir(exist_ok=True)
        shutil.copyfile(source,out/asset)
        return asset,source
    totals=Counter(s['segment'] for s in shots)
    page=Counter()
    for s,start,end in zip(shots,starts,starts[1:]+[duration]):
        seg=s['segment'];key='shot-'+s['id'];kind=s['template']; length=end-start
        page[seg]+=1
        number=f'{page[seg]:02} / {totals[seg]:02}' if totals[seg]>1 else ''
        def locate(phrase):
            t=at(seg,phrase)-start if chars(phrase) else -1
            if not 0<=t<length:
                raise ValueError(f"{s['id']}: body cue must occur inside this shot: {phrase}")
            return round(t,6)
        if kind=='summary':
            lines=data['intro']['screen']['adaptive']['lead'].splitlines()
            if len(lines)!=4 or len(s['highlights'])!=3:raise ValueError('Approved summary fits date + 3 lines; request a different template')
            frag=native('intro',dict(date=html.escape(lines[0]),**{f'row{i}':html.escape(l) for i,l in enumerate(lines[1:],1)},highlights=json.dumps([at(seg,c) for c in s['highlights']])));key='intro'
        elif kind=='closing':
            key='advert'
            # The promo beat follows the signed narration, not fixed copy: it
            # cues on the last non-empty line of the closing narration unless
            # the episode pins an explicit advert.invite override.
            narration_lines=[line.strip() for line in segments[seg]['narration'].splitlines() if line.strip()]
            invite=segments[seg].get('invite') or (narration_lines[-1] if narration_lines else '')
            if not isinstance(invite,str) or not invite.strip():
                raise ValueError('Closing narration needs a final sign-off line or an explicit advert.invite')
            invite=invite.strip()
            if not chars(invite) or chars(invite) not in chars(segments[seg]['narration']):
                raise ValueError(f'Closing invite must appear in the advert narration: {invite}')
            frag=native('advert',{'invite':round(at(seg,invite)-start,4)})
        elif kind in BODY_SLOTS:
            asset,dimensions=None,None
            if kind in BODY_MEDIA:
                asset,source=copy_media(s['id'],key)
                if kind=='evidence-image':dimensions=media_dimensions(source)
            elif kind == 'miejiang-paper':
                sticker = s['sticker']
                asset = f'assets/miejiang/body/{sticker}'
                (out / asset).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(SETS['standard'] / sticker, out / asset)
            frag=native('body',body_slots(s,key,number,asset,dimensions,locate))
        elif kind in EDITORIAL:
            screen={'title':s['title'],'category':s.get('category','资讯')}
            focus,layout=[],None
            if kind=='pricing':
                card=s['card'];screen['card']=card; prepare_card_assets(out,[card])
                focus=aligned_beats(dict(screen=screen,start=start,duration=length,character_range=[offsets[seg],offsets[seg]+len(chars(segments[seg]['narration']))]),clock)
            elif kind in ('list','choices'):
                beats=resolve_beats(s,locate,{i['id'] for i in s['items']},allow_text=True)
                targets={b['target'] for b in beats}
                spec={'layout':kind,'items':[dict(i,beat=i['id']) if i['id'] in targets else i for i in s['items']],
                      'numbered':False,'beats':[dict(id=b['target'],cue=item['cue']) for b,item in zip(beats,s.get('beats',[]))]}
                for i,b in enumerate(beats):
                    focus.append(dict(id=b['target'],start=b['time'],end=beats[i+1]['time'] if i+1<len(beats) else length))
                if s.get('lead'):spec['lead']=s['lead']
                if s.get('sticker'):spec['character']={'set':'chibi','file':s['sticker']}
                screen['adaptive']=spec
                prepare_adaptive_assets(out,[screen])
                layout=dual_card_layout(screen,out) if kind=='list' and len(s['items'])==2 else layout_plan(screen,out)
            frag=native('body',editorial_slots(s,key,number,locate,length,screen,focus,layout))
        else:
            asset,f=copy_media(s['id'],key)
            visual={'type':kind,'layout':'media-only','fit':'contain','file':asset}
            if kind=='video':
                if length>s['source_out']-s['source_in']+0.000001:
                    raise ValueError(f"{s['id']}: source interval is too short for the {'aligned' if voice else 'estimated'} shot; choose a later out point or a closer cue")
                visual['media_start']=s['source_in']
            frag=scene_html(key,{'title':'','category':'资讯'},length,visual=visual,visual_size=media_dimensions(f))
        mount(key,frag,start,length)
    cut=at('intro',data['captions'][1]);wipe=min(.75,cut*.45)
    if cut<=.3:raise ValueError('Opening cue too short')
    mount('opening-animation',native('opening-animation',dict(cut=cut,motion=cut-.12,wipe=wipe,wipe_start=cut-wipe,tail=wipe*.85,tail_start=cut-wipe*.85)),0,cut,True)
    for fname,t,secs,gain,fade in [('soft-land',.285728*cut/2.3,.24,.36,.035),('soft-flutter',1.30165*cut/2.3,.32,.38,.06),('soft-page',max(0,cut-.506667),.44,.67,.075)]:
        events.append(dict(source=f'assets/foley/{fname}.wav',start=t,duration=secs,gain=gain,fade_out=fade))
    for key,seg,src,label in transitions:
        t=holds[seg]['mount'] if seg in holds else at(seg,'')-1.4
        if t<0:raise ValueError('Insufficient room for approved transition')
        frag=native(src).replace(src,key)
        if label:frag=frag.replace('重大资讯',label)
        mount(key,frag,t,3.3,True)
        events.extend([dict(source='assets/foley/card-push.wav',start=t+.52,duration=.46,gain=.38,fade_out=.045),dict(source='assets/page-turn.mp3',start=t+1.4+1/30,duration=.38,gain=.16,fade_out=.08)])
    captions=[];srt=[];pos=0
    held_offsets={offsets[seg]:hold for seg,hold in holds.items()}
    spoken=caption_texts(data)
    display=data.get('caption_display',spoken) if holds else spoken
    for i,(cap,raw,line) in enumerate(zip(clock['captions'],spoken,display,strict=True)):
        next_pos=pos+len(chars(raw))
        t,end=cap['start'],cap['start']+cap['duration']
        if pos in held_offsets: t=max(t,held_offsets[pos]['end'])
        if next_pos in held_offsets: end=min(end,held_offsets[next_pos]['start'])
        if holds and (end<=t or any(t<h['end']-.00001 and end>h['start']+.00001 for h in holds.values())):
            raise ValueError(f'Caption {i+1} overlaps a section pause; inspect the caption boundary')
        n=end-t if holds else cap['duration']
        pos=next_pos
        captions.append(f'<div id="caption-{i}" class="clip caption" data-start="{t:.6f}" data-duration="{n:.6f}" data-track-index="3"><span>{html.escape(line)}</span></div>')
        srt.append(f'{i+1}\n{srt_time(t)} --> {srt_time(t+n)}\n{line}\n')
    audio=f'<audio id="master-voice" class="clip" src="{html.escape(voice["audio_src"],quote=True)}" data-start="0" data-duration="{duration}" data-track-index="2"></audio>' if voice else ''
    slots=dict(style=fixed_copy((VIDEO/'templates/bulletin.css').read_text(encoding='utf-8-sig'),locale),duration=duration,scenes=''.join(hosts),captions=''.join(captions),audio=audio+effect_elements(events))
    (out/'index.html').write_text(re.sub(r'\{\{(\w+)\}\}',lambda m:str(slots[m[1]]),fixed_copy((BASE/'index.html').read_text('utf8'),locale)),encoding='utf8')
    (out/'captions.srt').write_text('\n'.join(srt),encoding='utf8')
    summary={'duration':duration,'scenes':scenes,'clock_origin':'aligned_voice' if voice else 'silent_review_estimate'}
    if holds: summary['section_transition_pauses']=list(holds.values())
    write(out/'scene-timing.json',summary)
    write(out/'audio-mix.json',{'events':events})
    return duration

def project_digest(path):
    if path.suffix!='.html':return digest(path)
    # Studio serializes attributes, SVG and editor IDs on open. Compare the
    # browser document, preserving script/style contents, attributes and text.
    import html5lib
    parser=html5lib.HTMLParser(tree=html5lib.getTreeBuilder('etree'))
    doc=parser.parse(path.read_text(encoding='utf8'))
    for el in doc.iter():
        el.attrib.pop('data-hf-id',None)
    return digest([parser.compatMode,ElementTree.tostring(doc,encoding='unicode')])

def hashes(root):
    paths=[root/n for n in ('index.html','hyperframes.json','captions.srt','scene-timing.json','audio-mix.json')]
    paths+=list((root/'compositions').glob('*.html'))
    paths += [p for p in (root/'assets').rglob('*') if p.is_file() and not p.is_relative_to(root/'assets/voice')]
    return {p.relative_to(root).as_posix():project_digest(p) for p in paths}

def review(plan):
    data=read(plan.parent/'episode-plan.json');out=plan.parent/'hf-review'
    compile_project(out,plan,data,clock_for_review(data))
    verify(out,plan,data,clock_for_review(data))
    return out

def verify(root,plan,data,clock,voice=None):
    # Regenerate from registered sources, not from an episode-owned receipt.
    with tempfile.TemporaryDirectory(prefix='yangmao-hf-') as tmp:
        canonical=Path(tmp);compile_project(canonical,plan,data,clock,voice)
        want=hashes(canonical)
        for name,val in want.items():
            actual=root/name
            if not actual.is_file() or project_digest(actual)!=val: raise ValueError(f'Not the approved HF project: {name}')
    return want

def production_plan(root,path,data):
    if not path or not Path(path).is_file():raise ValueError('Daily production requires the reviewed hf-shots.json (--input); independent storyboards cannot be submitted')
    plan=episode_path(path)
    if plan.name!='hf-shots.json' or not plan.is_relative_to(VIDEO/'episodes'/data['edition_date']):raise ValueError('Template plan must belong to this edition')
    draft=read(plan.parent/'episode-plan.json')
    if (daily_locale(draft)!=daily_locale(data)
            or draft.get('caption_display')!=data.get('caption_display')
            or any(draft[k]!=data[k] for k in ('edition_date','narration','intro','stories','advert','captions'))):raise ValueError('Production inputs differ from the reviewed edition')
    verify(plan.parent/'hf-review',plan,draft,clock_for_review(draft))
    return plan
