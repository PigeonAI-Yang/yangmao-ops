"""Measured native-pixel layouts shared by daily and supplied-script scenes."""
import html
import math
import re
import shutil
from functools import lru_cache
from pathlib import Path
from PIL import Image, ImageFont
from fontTools.ttLib import TTFont
from common import ROOT, VIDEO, chars, digest, write
from info_cards import CONSERVATIVE_STICKERS, STICKER_FILES, registered_brand, brand_file

TEMPLATE = VIDEO / 'templates/adaptive-preview-v1'
FONT = VIDEO / 'templates/terminal/assets/fonts/body.ttf'
SETS = {'chibi': CONSERVATIVE_STICKERS / 'chibi',
        'standard': CONSERVATIVE_STICKERS / 'adult'}
AREA = {'x': 77, 'y': 286, 'width': 1634, 'height': 596}
LEVELS = [('L', 44, 48, 32), ('M', 40, 44, 28), ('S', 36, 42, 24)]


class LayoutError(ValueError):
    def __init__(self, code, message, **details):
        super().__init__(message)
        self.report = {'status': 'failed', 'code': code, 'message': message, **details}


def required_text(value, name, maximum=4000):
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise LayoutError('invalid_text', f'{name}: provide nonempty text, at most {maximum} characters')
    return value


def validate_adaptive(spec, narration=None):
    if not isinstance(spec, dict) or spec.get('layout') not in ('hero', 'list', 'choices'):
        raise LayoutError('layout_type', 'Use adaptive layout hero, list or choices')
    if set(spec) & {'start', 'end', 'duration', 'sec'}:
        raise LayoutError('estimated_clock', 'Adaptive production timing must use narration cues')
    if spec.get('lead') is not None:
        required_text(spec['lead'], 'lead')
    items = spec.get('items', [])
    if not isinstance(items, list) or len(items) > 12:
        raise LayoutError('item_count', 'Provide at most 12 items; split larger material into scenes')
    if spec['layout'] == 'choices' and not 2 <= len(items) <= 3:
        raise LayoutError('choice_count', 'Use 2–3 horizontal choices; split additional options')
    if spec['layout'] == 'list' and not items:
        raise LayoutError('item_count', 'A list scene requires items')
    if not items and not spec.get('lead'):
        raise LayoutError('empty_content', 'Provide a lead or visible items')
    ids = set()
    for item in items:
        iid = item.get('id')
        if not isinstance(iid, str) or not re.fullmatch('[a-z][a-z0-9-]{0,40}', iid) or iid in ids:
            raise LayoutError('item_id', 'Use unique lowercase item IDs')
        ids.add(iid)
        required_text(item.get('title'), 'item title', 400)
        if item.get('body') is not None:
            required_text(item['body'], 'item body')
    if isinstance(spec.get('columns'),bool) or spec.get('columns', 'auto') not in ('auto', 1, 2):
        raise LayoutError('columns', 'List columns must be auto, 1 or 2')
    if 'numbered' in spec and not isinstance(spec['numbered'],bool):
        raise LayoutError('numbered','Use a boolean numbered field')
    if not isinstance(spec.get('brands',[]),list):
        raise LayoutError('brands','Brand chips must be a list')
    for b in spec.get('brands', []):
        required_text(b.get('label'), 'brand label', 60)
        if b.get('icon'):
            registered_brand(b['icon'])
    if len(spec.get('brands', [])) > 2:
        raise LayoutError('brands', 'At most two brand chips fit this layout')
    character = spec.get('character')
    if character:
        if not isinstance(character,dict):
            raise LayoutError('character','Provide a character object with explicit set and file')
        if character.get('set') not in SETS or character.get('file') not in STICKER_FILES:
            raise LayoutError('character_id', 'Choose an approved chibi/standard set and sticker file')
        if character.get('on_overflow', 'error') not in ('error', 'omit'):
            raise LayoutError('character_policy', 'Character on_overflow must be error or omit')
    media = spec.get('media')
    if media:
        if not isinstance(media,dict) or media.get('file') is not None and not isinstance(media.get('file'),str):
            raise LayoutError('media','Provide a local image file and alternative text')
        if spec['layout'] != 'hero':
            raise LayoutError('media_layout', 'Use hero for image with text; keep list/choices as text scenes')
        if media.get('type', 'image') != 'image':
            raise LayoutError('media_type', 'Adaptive supports still images; use the existing media-only scene for video')
        if media.get('on_missing', 'error') not in ('error', 'text'):
            raise LayoutError('media_policy', 'Image on_missing must be error or text')
        required_text(media.get('alt'), 'image alternative text', 200)
    beats = spec.get('beats', [])
    if not isinstance(beats, list) or len(beats) > 12:
        raise LayoutError('beat_count', 'Use at most 12 authored narration cue beats')
    beat_ids = []
    for beat in beats:
        if set(beat) != {'id', 'cue'} or not re.fullmatch('[a-z][a-z0-9-]{0,40}', str(beat.get('id', ''))):
            raise LayoutError('beat_clock', 'Beats accept only a lowercase id and spoken cue, never seconds')
        cue = chars(required_text(beat['cue'], 'cue', 200))
        if not cue or beat['id'] in beat_ids or narration is not None and chars(narration).count(cue) != 1:
            raise LayoutError('beat_cue', 'Each beat cue must occur exactly once inside its scene narration')
        beat_ids.append(beat['id'])
    used = [x['beat'] for x in items + ([character] if character else []) if x.get('beat')]
    if spec.get('lead_beat') and not spec.get('lead'):
        raise LayoutError('lead_target','A lead beat needs actual lead text')
    used += [spec['lead_beat']] if spec.get('lead_beat') else []
    if set(used) != set(beat_ids):
        raise LayoutError('beat_target', 'Every beat must reference visible content/character, and every target must reference a declared beat')
    return spec


def adaptive_text(spec):
    validate_adaptive(spec)
    out = [b['label'] for b in spec.get('brands', [])]
    if spec.get('lead'):
        out.append(spec['lead'])
    for item in spec.get('items', []):
        out.append(item['title'])
        if item.get('body'):
            out.append(item['body'])
    return out


@lru_cache(maxsize=32)
def font(size, weight):
    value = ImageFont.truetype(str(FONT), size)
    try:
        axes = value.get_variation_axes()
        value.set_variation_by_axes([weight if a['name'] == b'Weight' else a['default'] for a in axes])
    except OSError:
        pass
    return value


@lru_cache(maxsize=1)
def supported_characters():
    with TTFont(FONT) as source:
        return set(source.getBestCmap())


@lru_cache(maxsize=512)
def measured_text(text, width, size, weight=600):
    value = font(size, weight)
    if '\t' in text:
        raise LayoutError('tab_width','Replace tabs with explicit spaces so native font measurements remain reproducible')
    missing = sorted({f'U+{ord(c):04X}' for c in text if c not in '\n\r\t' and ord(c) not in supported_characters()})
    if missing:
        raise LayoutError('missing_glyph', 'The bundled font does not contain these characters; change the glyphs or provide an authorized supported font', glyphs=missing)
    lines=[];paragraphs=[];rebalanced=0
    token_pattern=r'[A-Za-z0-9]+(?:[.\-_/+%:@][A-Za-z0-9]+)*(?:%|美元|人民币|分钟|小时|tokens?|MB|GB|px|元|秒|天|月|年)?|[^\n\r]'
    for paragraph in text.replace('\r','').split('\n'):
        tokens=re.findall(token_pattern,paragraph)
        joined=[]
        for token in tokens:
            if token in '，。！？；：、,.!?;:）】》”’' and joined:
                joined[-1]+=token
            elif joined and joined[-1][-1:] in '（【《“‘':
                joined[-1]+=token
            else:joined.append(token)
        current='';wrapped=[]
        for token in joined:
            if value.getlength(token)>width+.01:
                raise LayoutError('token_too_wide','Keep this identifier/number intact: use a wider layout or split the scene',token=token,width=width,font_size=size)
            if current and value.getlength(current+token)>width:
                wrapped.append(current);current=''
            current+=token
        wrapped.append(current)
        # Rebalance only automatically wrapped tails; explicit paragraph boundaries remain intact.
        if len(wrapped)>1 and (len(wrapped[-1].strip())<=2 or value.getlength(wrapped[-1])<width*.45):
            pair=wrapped[-2]+wrapped[-1]
            pair_tokens=re.findall(token_pattern,pair)
            candidates=[]
            for i in range(1,len(pair_tokens)):
                left,right=''.join(pair_tokens[:i]),''.join(pair_tokens[i:])
                if not left.strip() or not right.strip() or right[:1] in ' ，。！？；：、,.!?;:）】》”’':continue
                a,b=value.getlength(left),value.getlength(right)
                if a<=width and b<=width and min(len(left.strip()),len(right.strip()))>=2:
                    candidates.append((abs(a-b),left,right))
            if candidates:
                _,left,right=min(candidates)
                wrapped[-2:]=[left,right];rebalanced+=1
        start=len(lines);lines.extend(wrapped)
        paragraphs.append({'start_line':start,'line_count':len(wrapped),'explicit_length':len(paragraph)})
    ascent, descent = value.getmetrics()
    leading = max(math.ceil(size * 1.5), ascent + descent + 2)
    source_lines=list(lines)
    explicit_starts={p['start_line'] for p in paragraphs}
    lines=[line if i in explicit_starts else line.lstrip(' ') for i,line in enumerate(lines)]
    widths = [round(value.getlength(line), 3) for line in lines]
    if max(widths, default=0) > width + .01:
        raise LayoutError('glyph_width', 'Text contains a glyph wider than this column; change layout')
    return {'text': text, 'lines': lines,'source_lines':source_lines, 'font_size': size, 'weight': weight, 'line_height': leading,
            'height': len(lines) * leading, 'measured_widths': widths,'paragraphs':paragraphs,'rebalanced_tails':rebalanced,
            'ink_boxes': [list(value.getbbox(line)) for line in lines], 'font_ascent': ascent, 'font_descent': descent}


def rect(x, y, width, height):
    return {k: round(v, 3) for k, v in zip(('x', 'y', 'width', 'height'), (x, y, width, height))}


def ink_center(text,size,weight,line_height):
    face=font(size,weight);ascent,descent=face.getmetrics()
    bounds=face.getbbox(text,anchor='ls')
    return (line_height-ascent-descent)/2+ascent+(bounds[1]+bounds[3])/2


def character_geometry(character, secondary=False, opening_summary=False):
    if not character:
        return None
    source = SETS[character['set']] / character['file']
    with Image.open(source) as image:
        width, height = image.size
        alpha=image.getchannel('A')
        bbox = alpha.getbbox()
        optical=alpha.point(lambda a:255 if a>=16 else 0).getbbox()
        stability={str(t):alpha.point(lambda a:255 if a>=t else 0).getbbox() for t in (8,16,32,64)}
    if bbox is None:
        raise LayoutError('empty_alpha', 'The selected character has no visible alpha pixels')
    optical=optical or bbox
    ow,oh=optical[2]-optical[0],optical[3]-optical[1]
    adult=character['set']=='standard'
    target_height=1080 if adult else 410
    scale = min(target_height/oh,(480 if adult else 410)/ow)
    if adult and opening_summary:
        scale *= 1.5
    if not adult:scale=min(scale,AREA['height']/height)
    w, h = width * scale, height * scale
    x = AREA['x'] + AREA['width'] - w
    y = max(AREA['y'],AREA['y']+AREA['height']-h-12)
    if adult:
        x=AREA['x']+AREA['width']-32-optical[2]*scale
        y=AREA['y']+12-optical[1]*scale
    full_optical=rect(x+optical[0]*scale,y+optical[1]*scale,ow*scale,oh*scale)
    visible={**full_optical,'height':round(min(full_optical['height'],AREA['y']+AREA['height']-12-full_optical['y']),3)}
    crop=rect(visible['x']-12,AREA['y'],visible['width']+24,AREA['height']-12) if adult else None
    return {'set': character['set'], 'file': character['file'], 'source_size': [width,height], 'source_alpha': list(bbox),
            'optical_alpha':list(optical),'optical_threshold':16,'alpha_stability':stability,'role':'co_presenter' if secondary else 'presenter',
            'image_box': rect(x,y,w,h), 'visible_box': visible,'full_optical_box':full_optical,'clip_box':crop,'framing':'waist_portrait' if adult else 'complete_sticker','integrity_box':rect(x+bbox[0]*scale,y+bbox[1]*scale,(bbox[2]-bbox[0])*scale,(bbox[3]-bbox[1])*scale),
            'reserved_width':round(AREA['x']+AREA['width']-visible['x']+40,3), 'source_hash': digest(source), 'asset': f'assets/miejiang/{character["set"]}/{character["file"]}',
            'beat': character.get('beat')}


def shift_character(character, dx=0, dy=0):
    for key in ('image_box','visible_box','integrity_box','full_optical_box','clip_box'):
        box=character.get(key)
        if box:
            box['x']=round(box['x']+dx,3);box['y']=round(box['y']+dy,3)


def media_geometry(root, media, available):
    if not media:
        return None
    filename = media.get('file', '')
    if not filename and media.get('on_missing') == 'text':
        return {'status':'text_fallback','reason':'image_missing','file':None}
    source = (root / filename).resolve()
    evidence = (root / 'assets/evidence').resolve()
    if not filename.startswith('assets/evidence/') or '..' in Path(filename).parts or not source.is_relative_to(evidence):
        raise LayoutError('media_path', 'Use a local image inside assets/evidence')
    if not source.is_file():
        if media.get('on_missing') == 'text':
            return {'status':'text_fallback', 'reason':'image_missing', 'file':filename}
        raise LayoutError('image_missing', 'Copy the source image into assets/evidence or explicitly choose on_missing=text', file=filename)
    if source.suffix.lower() == '.svg':
        from terminal import media_dimensions
        width, height = media_dimensions(source)
    elif source.suffix.lower() in ('.png','.jpg','.jpeg','.webp'):
        with Image.open(source) as image:
            if getattr(image, 'n_frames', 1) != 1:
                raise LayoutError('animated_image', 'Use still images here or move animation to a media-only scene')
            width,height = image.size
            if image.getexif().get(274) in (5,6,7,8):
                width,height=height,width
            if 'A' in image.getbands() and image.getchannel('A').getbbox() is None:
                raise LayoutError('empty_image','The selected image has no visible pixels; provide a visible source or choose text fallback')
    else:
        raise LayoutError('image_format', 'Use PNG/JPEG/WebP/SVG still imagery')
    if not math.isfinite(width) or not math.isfinite(height) or min(width,height)<=0:
        raise LayoutError('image_dimensions','The source image must have positive finite display dimensions')
    ratio = width / height
    max_width = 300 if ratio < .85 else 420 if ratio < 1.3 else 520
    scale = min((max_width - 48) / width, (AREA['height'] - 64) / height)
    w,h = width*scale,height*scale
    frame_width,frame_height = w+48,h+48
    x = AREA['x'] + available - frame_width
    y = AREA['y'] + (AREA['height'] - frame_height)/2
    return {'status':'available', 'file':filename, 'alt':media['alt'], 'source_size':[width,height], 'source_hash':digest(source),
            'frame':rect(x,y,frame_width,frame_height), 'image_box':rect(x+24,y+24,w,h), 'reserved_width':frame_width+32}


def layout_plan(screen, root, _levels=None, _compose=True, _lead_size=None, *, opening_summary=False, fixed_card_type=False):
    spec = validate_adaptive(screen['adaptive'])
    opening_summary = opening_summary and spec['layout']=='hero' and not any(spec.get(k) for k in ('items','media','brands'))
    title = required_text(screen.get('title'), 'screen title', 400)
    category = screen.get('category', '讲解')
    required_text(category, 'category', 12)
    cat_probe=measured_text(category,10000,40,700)
    if len(cat_probe['lines'])!=1:
        raise LayoutError('category_capacity','Keep the category label on one short line')
    cat_width = math.ceil(cat_probe['measured_widths'][0]) + 48
    title_width = AREA['width'] - cat_width - 40
    heading = None
    for size in ((76,64,56,48,44) if opening_summary else (64,56,48,44)):
        try:candidate = measured_text(title,title_width,size,700)
        except LayoutError as error:
            if error.report['code']=='token_too_wide':continue
            raise
        if candidate['height'] <= 140:
            heading = {**candidate, **rect(AREA['x']+cat_width+40,120,title_width,candidate['height'])}
            break
    if not heading:
        raise LayoutError('heading_capacity', 'Shorten the heading or split the title across scenes; no facts were clipped', minimum_font=44)
    title_center=heading['y']+ink_center(heading['lines'][0],heading['font_size'],700,heading['line_height'])
    category_y=title_center-ink_center(category,40,700,72)
    character = character_geometry(spec.get('character'),secondary=bool(spec.get('media')),opening_summary=opening_summary)
    attempts = []
    character_options = [character]
    if character and spec['character'].get('on_overflow') == 'omit':
        character_options.append(None)
    for selected in character_options:
        available = AREA['width'] - (selected['reserved_width'] if selected else 0)
        media = media_geometry(root,spec.get('media'),available)
        usable = available - (media['reserved_width'] if media and media['status']=='available' else 0)
        for level,body_size,title_size,gap in _levels or LEVELS:
            lead_size=min(_lead_size or body_size,44,max(36,int(heading['font_size']*.75)))
            if opening_summary:
                lead_size=min(body_size + 20,heading['font_size'])
            try:lead = measured_text(spec['lead'],usable,lead_size) if spec.get('lead') else None
            except LayoutError as error:
                if error.report['code']=='token_too_wide':
                    attempts.append({'level':level,'reason':'lead_identifier_width'});continue
                raise
            brands = spec.get('brands', [])
            brand_height = 64 if brands else 0
            brand_probes=[measured_text(b['label'],10000,28,700) for b in brands]
            if any(len(p['lines'])!=1 for p in brand_probes):
                raise LayoutError('brand_lines','Keep each brand chip on one line')
            brand_width = sum(p['measured_widths'][0]+36+(50 if brand_file(b) else 0) for b,p in zip(brands,brand_probes)) + max(0,len(brands)-1)*16
            if brand_width > usable:
                attempts.append({'level':level,'reason':'brand_chips_too_wide'});continue
            y = AREA['y'] + (brand_height+20 if brands else 0)
            blocks = []
            if lead:
                blocks.append({**lead, **rect(AREA['x'],y,usable,lead['height']), 'key':'lead','beat':spec.get('lead_beat')})
                y += lead['height'] + (gap if spec.get('items') else 0)
            room = AREA['y']+AREA['height']-y
            items = spec.get('items', [])
            columns = [len(items),1] if spec['layout']=='choices' else [1,2] if spec['layout']=='list' and spec.get('columns','auto')=='auto' else [spec.get('columns',1) if spec.get('columns') in (1,2) else 1]
            for count in columns:
                if count == 0:count=1
                cells,panels = [],[]
                rows = math.ceil(len(items)/count) if items else 0
                cell_width = (usable-gap*(count-1))/count
                heights=[]
                for item in items:
                    numbered = bool(spec.get('numbered'))
                    panel_body=40 if fixed_card_type else min(body_size,40 if cell_width>=850 else 38 if cell_width>=650 else 36)
                    panel_title=48 if fixed_card_type else min(title_size,48 if cell_width>=850 else 44 if cell_width>=650 else 42)
                    padding=max(32,math.ceil(panel_body*.85))
                    indent = 64 if numbered else 0
                    width = cell_width - padding*2 - indent
                    if width < 240:break
                    try:
                        head = measured_text(item['title'],width,panel_title,700)
                        body = measured_text(item['body'],width,panel_body) if item.get('body') else None
                    except LayoutError as error:
                        if error.report['code']=='token_too_wide':break
                        raise
                    if spec['layout']=='choices' and count>1 and len(head['lines'])>2:break
                    height = padding*2+head['height']+(16+body['height'] if body else 0)
                    heights.append(max(height,padding*2+48 if numbered else 0));cells.append((head,body,indent,padding))
                if len(cells)!=len(items):continue
                row_heights = [max(heights[r*count:(r+1)*count]) for r in range(rows)]
                total = sum(row_heights)+max(0,rows-1)*gap
                if lead and lead['height'] > AREA['height'] or total > room:
                    attempts.append({'level':level,'columns':count,'needed_height':total,'available_height':room,
                                     'lead_height':lead['height'] if lead else 0,'usable_width':round(usable,3),
                                     'character_set':selected['set'] if selected else None});continue
                for i,(item,(head,body,indent,padding)) in enumerate(zip(items,cells)):
                    row,col=divmod(i,count)
                    px = AREA['x']+col*(cell_width+gap)
                    py = y+sum(row_heights[:row])+row*gap
                    panels.append({**rect(px,py,cell_width,row_heights[row]),'id':item['id'],'number':i+1 if spec.get('numbered') else None,'beat':item.get('beat'),
                                   'padding':padding,'title_font':head['font_size'],'body_font':body['font_size'] if body else panel_body,
                                   'title_band_height':head['height'],'title_body_gap':16,'title_alignment':'independent_grouping'})
                    tx,ty=px+padding+indent,py+padding
                    blocks.append({**head,**rect(tx,ty,cell_width-padding*2-indent,head['height']),'key':item['id']+'-title','beat':item.get('beat')})
                    if body:
                        blocks.append({**body,**rect(tx,ty+head['height']+16,cell_width-padding*2-indent,body['height']),'key':item['id']+'-body','beat':None})
                if not items and y > AREA['y']+AREA['height']:continue
                plan = {'status':'fit','layout':spec['layout'],'level':level,'body_font':body_size,'lead_font':lead['font_size'] if lead else None,'item_title_font':title_size,'minimum_body_font':36,
                        'content_area':AREA,'heading':heading,'category':{**rect(AREA['x'],category_y,cat_width,72),'text':category},
                        'heading_alignment':{'first_line_ink_center':round(title_center,3),'divider_y':round(title_center-29,3),'method':'loaded-font glyph center, not shared top edge'},
                        'blocks':blocks,'panels':panels,'columns':count,'gap':gap,'character':selected,'media':media,
                        'choice_variant':'stacked' if spec['layout']=='choices' and count==1 else 'columns',
                        'character_omitted':bool(character and not selected),'brand_box':rect(AREA['x'],AREA['y'],usable,brand_height),
                        'font_hash':digest(FONT),'font_measurement':'Pillow FreeType/RAQM, bundled variable font at authored CSS weight', 'attempts':attempts}
                return compose_hero(plan,screen,root) if _compose else plan
    raise LayoutError('scene_capacity', 'Split this scene at item/cue boundaries, change layout, or explicitly omit the optional character; text was not clipped or shrunk below 36px',
                      minimum_body_font=36,attempts=attempts,
                      actions=['Split the lead into additional authored scenes without removing facts',
                               'Split items into the suggested groups and bind each new scene to the existing narration',
                               'Try hero without an image, fewer list columns, or explicitly set character.on_overflow=omit'],
                      split_groups=[list(i['id'] for i in spec.get('items',[]))[j:j+3] for j in range(0,len(spec.get('items',[])),3)])


def text_group(plan):
    boxes=plan['blocks']+plan['panels']+([plan['brand_box']] if plan['brand_box']['height'] else [])
    top=min(b['y'] for b in boxes)
    bottom=max(b['y']+b['height'] for b in boxes)
    return top,bottom


def compose_hero(plan, screen, root):
    """Keep typography subordinate to the heading and assign one main graphic."""
    if plan['layout']!='hero':
        if plan['character'] and plan['panels']:
            character=plan['character'];box=character.get('clip_box') or character['image_box'];optical=character['visible_box']
            bottom=max(p['y']+p['height'] for p in plan['panels'])
            shift=max(AREA['y']-box['y'],min(AREA['y']+AREA['height']-box['y']-box['height'],bottom+20-optical['y']-optical['height']))
            shift_character(character,dy=shift)
        return plan
    top,bottom=text_group(plan);height=bottom-top
    if height>AREA['height']*.65:
        plan['composition']={'mode':'top_aligned_dense','measured_text_height':round(height,3),'lead_enlarged':False}
        return plan
    media=plan['media'] if plan['media'] and plan['media']['status']=='available' else None
    character=plan['character']
    # Share a stage, with the source image above and the presenter grounded below.
    target=media['frame']['y']+media['frame']['height']/2 if media else AREA['y']+AREA['height']/2
    if character:
        box=character.get('clip_box') or character['image_box'];optical=character['visible_box']
        wanted=(AREA['y']+AREA['height']-16-(optical['y']+optical['height'])) if media else (AREA['y']+AREA['height']/2-optical['y']-optical['height']/2)
        shift=max(AREA['y']-box['y'],min(AREA['y']+AREA['height']-box['y']-box['height'],wanted))
        shift_character(character,dy=shift)
    line=next((b['line_height'] for b in plan['blocks'] if b['key']=='lead'),60)
    # Bound the title-to-copy distance instead of centering a short paragraph in a tall void.
    destination=AREA['y'] if not media and not character else min(AREA['y']+line,max(AREA['y'],target-height/2))
    shift=destination-top
    for box in plan['blocks']+plan['panels']+[plan['brand_box']]:box['y']=round(box['y']+shift,3)
    if character and not media and not plan['panels'] and not plan['brand_box']['height']:
        ink_width=max(max(b['measured_widths'],default=0) for b in plan['blocks'])
        cluster_width=ink_width+100+character['visible_box']['width']
        text_x=AREA['x']+(AREA['width']-cluster_width)/2
        figure_x=text_x+ink_width+100
        dx=figure_x-character['visible_box']['x']
        shift_character(character,dx=dx)
        for block in plan['blocks']:
            block['x']=round(text_x,3);block['width']=round(ink_width+1,3)
        center=character['visible_box']['y']+character['visible_box']['height']*.42
        text_shift=max(AREA['y'],center-height/2)-min(b['y'] for b in plan['blocks'])
        for block in plan['blocks']:block['y']=round(block['y']+text_shift,3)
    plan['composition']={'mode':'editorial_hero','main_subject':'image' if media else 'explanation',
                         'secondary_character':False,'character_role':'co_presenter' if media and character else 'presenter' if character else None,'text_shift':round(shift,3),'lead_enlarged':False,
                         'lead_to_heading_ratio':round((plan['lead_font'] or plan['body_font'])/plan['heading']['font_size'],3),
                         'graphic_alignment':'shared_stage_staggered_baselines' if media else 'compact_presenter_group','source_ratio_changed':False}
    return plan


def aligned_focus(scene, timing):
    spec = scene['screen']['adaptive']
    lo,hi = scene['character_range']
    segment = timing['characters'][lo:hi]
    validate_adaptive(spec,segment)
    output = []
    for beat in spec.get('beats', []):
        index = lo + segment.index(chars(beat['cue']))
        start = round(timing['character_starts'][index]-scene['start'],4)
        if not -.001 <= start < scene['duration']:
            raise LayoutError('cue_clock', 'The cue does not fit the locked master scene clock')
        output.append({'id':beat['id'],'start':max(0,start)})
    if any(a['start']>=b['start'] for a,b in zip(output,output[1:])):
        raise LayoutError('cue_order','Arrange beats in actual narration order')
    for i,beat in enumerate(output):
        beat['end'] = output[i+1]['start'] if i+1<len(output) else scene['duration']
    return output


def selected_assets(spec, root):
    sources = {}
    if spec.get('character'):
        c=spec['character'];sources[f'miejiang/{c["set"]}/{c["file"]}']=SETS[c['set']]/c['file']
    for brand in spec.get('brands', []):
        if brand.get('icon'):
            _,source=registered_brand(brand['icon'])
            if source:sources[brand_file(brand)]=source
    if spec.get('media',{}).get('file'):
        source=(root/spec['media']['file']).resolve()
        if not source.is_relative_to((root/'assets/evidence').resolve()):
            raise LayoutError('media_path','Keep adaptive image sources inside assets/evidence')
        if source.is_file():sources['evidence-source:'+spec['media']['file']]=source
    return sources


def prepare_adaptive_assets(root, screens):
    for screen in screens:
        for relative,source in selected_assets(screen['adaptive'],root).items():
            if relative.startswith('evidence-source:'):continue
            dest=root/'assets'/relative;dest.parent.mkdir(parents=True,exist_ok=True)
            if source.resolve()!=dest.resolve():shutil.copy2(source,dest)


def adaptive_inputs(data, root):
    segments = data.get('scenes') if data.get('mode')=='explainer' else [data.get('intro',{}),*data.get('stories',[]),data.get('advert',{})]
    specs=[s['screen']['adaptive'] for s in segments if s.get('screen',{}).get('adaptive')]
    return {'font':digest(FONT),'renderer':digest(Path(__file__)),'style':digest(TEMPLATE/'adaptive.css'),
            'assets':{k:digest(p) for spec in specs for k,p in selected_assets(spec,root).items()},
            'brand_records':digest([registered_brand(b['icon'])[0] for spec in specs for b in spec.get('brands',[]) if b.get('icon')])}


def require_layout_report(root, data):
    segments=[(s['id'],s) for s in data.get('scenes',[])] if data.get('mode')=='explainer' else [('intro',data.get('intro',{})),*[(s['id'],s) for s in data.get('stories',[])],('advert',data.get('advert',{}))]
    ids=[sid for sid,s in segments if s.get('screen',{}).get('adaptive')]
    if ids:
        from common import read
        path=root/'adaptive-layout.json'
        if not path.is_file():raise LayoutError('layout_report_missing','Build measured adaptive layouts before checking or rendering')
        report=read(path)
        if report.get('status')!='fit' or set(report.get('scenes',{}))!=set(ids):
            raise LayoutError('layout_not_fit','Resolve each failed adaptive scene and rebuild before checking or rendering')


def css_box(box):
    return ';'.join(f'{name}:{box[key]}px' for name,key in [('left','x'),('top','y'),('width','width'),('height','height')])


def media_markup(sid, media, shared=False):
    from terminal import paper_outline
    box=media['frame'];inner=media['image_box'];e=html.escape
    identity=f' data-adaptive-media="{sid}"' if shared else ''
    return f'<figure class="adaptive-image" style="{css_box(box)}"{identity}>{paper_outline(box["width"],box["height"],sid)}<img src="{e(media["file"],quote=True)}" alt="{e(media["alt"],quote=True)}" style="left:24px;top:24px;width:{inner["width"]}px;height:{inner["height"]}px"></figure>'


def presenter_backdrop(character, media):
    box=character['visible_box']
    x=box['x']-24;y=box['y']+box['height']*.18
    width=box['width']+48;height=box['height']*.82+12
    if media and media['status']=='available':
        frame=media['frame'];x=frame['x']+frame['width']*.35
        width=box['x']+box['width']+24-x
        y=min(y,frame['y']+frame['height']*.3)
        height=max(box['y']+box['height']+12,frame['y']+frame['height'])-y
    return f'<svg class="presenter-backdrop" aria-hidden="true" viewBox="0 0 600 600" preserveAspectRatio="none" style="{css_box(rect(x,y,width,height))}"><path class="presenter-paper" d="M28 86 Q184 12 531 55 L578 491 Q353 571 51 538 Z"/><path class="presenter-sweep" d="M37 517 Q255 552 565 493"/><path class="presenter-tape" d="M412 38 L531 16 545 60 423 79 Z"/></svg>'


def adaptive_markup(sid, screen, duration, focus, plan, _phase=None, _with_media=True, *, exact_marks=None):
    e=html.escape;spec=screen['adaptive']
    if plan.get('pre_character') and _phase is None:
        after=dict(plan);after.pop('pre_character')
        heading,a,at=adaptive_markup(sid,screen,duration,focus,after,_phase='after',_with_media=False,exact_marks=exact_marks)
        _,b,bt=adaptive_markup(sid,screen,duration,focus,plan['pre_character'],_phase='before',_with_media=False,exact_marks=exact_marks)
        before=f'[data-adaptive-phase="{sid}-before"]';after_selector=f'[data-adaptive-phase="{sid}-after"]'
        switch=plan['character_starts_at']
        body=f'<div class="adaptive-phase" data-adaptive-phase="{sid}-before" style="opacity:1">{b}</div><div class="adaptive-phase" data-adaptive-phase="{sid}-after" style="opacity:0">{a}</div>'
        events=bt+at+[f'tl.set(\'{before}\',{{opacity:0}},{switch});',f'tl.set(\'{after_selector}\',{{opacity:1}},{switch});']
        media=plan['media']
        if media and media['status']=='available':
            first=plan['pre_character']['media']
            body+=media_markup(sid,first,shared=True)
            dx=round(media['frame']['x']-first['frame']['x'],3);dy=round(media['frame']['y']-first['frame']['y'],3)
            events.append(f'tl.set(\'[data-adaptive-media="{sid}"]\',{{x:{dx},y:{dy}}},{switch});')
        return heading,body,events
    scope=sid+('-'+_phase if _phase else '')
    if [b['id'] for b in focus]!=[b['id'] for b in spec.get('beats',[])]:
        raise LayoutError('unresolved_clock','Resolve adaptive narration cues on the final voice clock before building')
    if any(not 0<=b['start']<b['end']<=duration for b in focus):
        raise LayoutError('invalid_clock','Adaptive focus must stay inside the locked scene')
    def beat_attr(beat):return f' data-adaptive-beat="{beat}"' if beat else ''
    initial={beat['id']:int(beat['start']==0) for beat in focus}
    def copy(block):
        style=css_box(block)+f';font-size:{block["font_size"]}px;font-weight:{block["weight"]};line-height:{block["line_height"]}px'
        beat=block.get('beat')
        if beat:style+=f';--adaptive-active:{initial.get(beat,0)}'
        lines=[]
        exact=(exact_marks or {}).get(block.get('key'))
        for i,line in enumerate(block['lines']):
            content=e(line) if line else '&#8203;'
            if beat and exact and exact in line:
                left,right=line.split(exact,1)
                content=e(left)+f'<span class="adaptive-ink">{e(exact)}</span>'+e(right)
            elif beat and not exact and i==0 and line:
                # A single text-owned, ink-length accent; never a rail on a blank box edge.
                limit=min(block['width']*.8,block['font_size']*8)
                tokens=re.findall(r'[A-Za-z0-9]+(?:[.\-_/+%][A-Za-z0-9]+)*|.',line)
                phrase=''
                for token in tokens:
                    if font(block['font_size'],block['weight']).getlength(phrase+token)>limit:break
                    phrase+=token
                if not phrase:phrase=tokens[0]
                content=f'<span class="adaptive-ink">{e(phrase)}</span>'+e(line[len(phrase):])
            lines.append(f'<span class="adaptive-line">{content}</span>')
        lines='\n'.join(lines)
        return f'<div class="adaptive-copy" data-adaptive-element="{block.get("key","heading")}" style="{style}"{beat_attr(block.get("beat"))}>{lines}</div>'
    category=plan['category']
    heading=f'<div class="adaptive-heading"><div class="adaptive-category" style="{css_box(category)}">{e(category["text"])}</div><div class="adaptive-divider" style="left:{category["x"]+category["width"]+18}px;top:{plan["heading_alignment"]["divider_y"]}px"></div>{copy(plan["heading"])}</div>'
    parts=[]
    for panel in plan['panels']:
        number=f'<span class="adaptive-number">{panel["number"]}</span>' if panel['number'] else ''
        parts.append(f'<div class="adaptive-panel" style="{css_box(panel)};--panel-pad:{panel["padding"]}px">{number}</div>')
    parts += [copy(block) for block in plan['blocks']]
    if spec.get('brands'):
        chips=[]
        for brand in spec['brands']:
            file=brand_file(brand)
            icon=f'<span class="adaptive-brand-icon" role="img" aria-label="{e(brand["label"],quote=True)}" style="background-image:url(\'assets/{file}\')"></span>' if file else ''
            chips.append(f'<span class="adaptive-brand">{icon}{e(brand["label"])}</span>')
        parts.append(f'<div class="adaptive-brands" style="{css_box(plan["brand_box"])}">{"".join(chips)}</div>')
    media=plan['media']
    if media and media['status']=='available' and _with_media:
        parts.append(media_markup(sid,media))
    character=plan['character']
    if character:
        reveal=f' data-adaptive-reveal="{character["beat"]}"' if character.get('beat') else ''
        opacity=initial.get(character['beat'],0) if character.get('beat') else 1
        box=character['image_box'];crop=character.get('clip_box')
        if crop:
            inner={**box,'x':round(box['x']-crop['x'],3),'y':round(box['y']-crop['y'],3)}
            image=f'<div class="adaptive-character-crop" style="{css_box(crop)}"><img class="adaptive-character" src="{character["asset"]}" alt="咩酱" style="{css_box(inner)}" data-layout-allow-overflow data-layout-reason="Human-authorized waist-up framing of the intact adult PNG; the measured crop retains face, horns and gesture while clipping the lower body."></div>'
        else:image=f'<img class="adaptive-character" src="{character["asset"]}" alt="咩酱" style="{css_box(box)}">'
        artwork=(presenter_backdrop(character,media) if character.get('backdrop',True) else '')+image
        parts.insert(0,f'<div class="adaptive-presenter" style="opacity:{opacity}"{reveal}>{artwork}</div>')
    body=f'<div class="adaptive-content" data-adaptive-scene="{scope}">{"".join(parts)}</div>'
    tweens=[]
    for beat in focus:
        selector=f'[data-adaptive-scene="{scope}"] [data-adaptive-beat="{beat["id"]}"]'
        if f'data-adaptive-beat="{beat["id"]}"' in body:
            if beat['start']>0:tweens.append(f'tl.set(\'{selector}\',{{"--adaptive-active":1}},{beat["start"]});')
            if beat['end']<duration:tweens.append(f'tl.set(\'{selector}\',{{"--adaptive-active":0}},{beat["end"]});')
        if character and character.get('beat')==beat['id']:
            selector=f'[data-adaptive-scene="{scope}"] [data-adaptive-reveal="{beat["id"]}"]'
            if beat['start']>0:tweens.append(f'tl.set(\'{selector}\',{{opacity:1}},{beat["start"]});')
    return heading,body,tweens
