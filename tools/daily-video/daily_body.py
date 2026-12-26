"""Approved daily body scenes, with explicit image role and protected crop regions."""
import html
import json
import re

from adaptive import TEMPLATE as ADAPTIVE, adaptive_markup, measured_text, required_text
from common import VIDEO
from terminal import screen_body

BASE = VIDEO / 'templates/daily-accepted-v1'
MEDIA_FIELDS = {'file', 'usage', 'license_evidence', 'alt'}
COMMON_FIELDS = {'title', 'category', 'beats'}
ILLUSTRATION_COPY = {'label', 'headline', 'description'}
BODY_SLOTS = {
    'illustration': COMMON_FIELDS | MEDIA_FIELDS | ILLUSTRATION_COPY,
    'miejiang-paper': COMMON_FIELDS | ILLUSTRATION_COPY | {'sticker'},
    'api-pricing': COMMON_FIELDS | {'rates', 'note'},
    'evidence-image': COMMON_FIELDS | MEDIA_FIELDS | {'source', 'crop', 'preserve', 'findings', 'focus_regions'},
    'ranking': COMMON_FIELDS | {'source', 'metric', 'snapshot', 'score_label', 'rows'},
}
BODY_MEDIA = {'illustration', 'evidence-image'}
EDITORIAL = {'text', 'list', 'choices', 'pricing'}
E = html.escape


def one_line(value, width, size, weight, name):
    text = required_text(value, name, 200)
    result = measured_text(text, width, size, weight)
    if len(result['lines']) != 1:
        raise ValueError(f'{name} does not fit the approved layout; use shorter copy or split the shot')
    return result['measured_widths'][0]


def rect(value, name):
    if (not isinstance(value, list) or len(value) != 4 or
            any(type(v) is not int for v in value) or min(value[:2]) < 0 or min(value[2:]) <= 0):
        raise ValueError(f'{name}: expected [x, y, width, height] in source-image pixels')
    return value


def contains(outer, inner, margin=0):
    x,y,w,h = outer
    a,b,c,d = inner
    return x+margin <= a and y+margin <= b and a+c+margin <= x+w and b+d+margin <= y+h


def validate_crop(shot, dimensions):
    crop = rect(shot['crop'], 'Evidence crop')
    if not contains([0,0,*dimensions], crop):
        raise ValueError('Evidence crop is outside the original image')
    if crop[3]*1628 > crop[2]*568:
        raise ValueError('Evidence crop is too tall at full width; split it across shots to preserve the subtitle area')
    keep = shot.get('preserve')
    if not isinstance(keep, list) or not keep or not any(r.get('kind')=='label' for r in keep if isinstance(r,dict)):
        raise ValueError('Mark the key labels and any visible arrows with protected rectangles')
    for item in keep:
        if not isinstance(item,dict) or set(item)!={'kind','label','rect'} or item['kind'] not in {'arrow','label','context'}:
            raise ValueError('Protected evidence region needs kind (arrow, label or context), label and rect')
        label = required_text(item['label'], 'protected region label', 100)
        if not contains(crop, rect(item['rect'], label), margin=4):
            raise ValueError(f'Crop would clip or crowd protected {item["kind"]}: {label}')


def mark(target, text):
    return f'<span class="mark" data-emphasis="{E(target,quote=True)}"><i aria-hidden="true"></i>{E(text)}</span>'


def illustration(shot, asset):
    one_line(shot['label'],740,33,650,'Illustration label')
    one_line(shot['headline'],740,76,800,'Illustration headline')
    one_line(shot['description'],740,39,600,'Illustration description')
    paper = shot['template'] == 'miejiang-paper'
    alt = '咩酱' if paper else shot['alt']
    figure = f'<img class="presenter" src="{E(asset,quote=True)}" alt="{E(alt,quote=True)}">'
    if paper:
        figure = f'<div class="paper-presenter">{figure}</div>'
    return (f'<div class="text-grid"><article class="pane lead-copy">'
            f'<p class="card-label">{E(shot["label"])}</p><strong>{mark("headline",shot["headline"])}</strong>'
            f'<p class="description">{E(shot["description"])}</p></article>'
            f'{figure}</div>'), {'headline'}


def rate_panel(rate, target, width, prefix=False):
    amount = rate['amount']
    available = width-102
    w = one_line(amount,available,116,800,'API rate')
    w += one_line(rate['currency'],available,43,700,'API currency')+13
    if w>available:
        raise ValueError('API rate and currency do not fit together')
    one_line(rate['label'],available,33,650,'API rate heading')
    one_line(rate['unit'],available,35,600,'API rate unit')
    value = E(amount)
    currency = f'<span class="currency">{E(rate["currency"])}</span>'
    return (f'<article class="pane rate" data-rate-focus="{E(target,quote=True)}"><p class="card-label">{E(rate["label"])}</p>'
            f'<p class="value number">{currency+value if prefix else value+currency}</p>'
            f'<p class="unit">{E(rate["unit"])}</p></article>')


def api_pricing(shot):
    rates = shot['rates']
    if not isinstance(rates,list) or len(rates)!=2 or not all(isinstance(r,dict) and
            set(r)=={'kind','label','amount','currency','unit'} for r in rates) or [r['kind'] for r in rates]!=['input','output']:
        raise ValueError('Standard API pricing requires the input and output rates in that order')
    panels = []
    for rate in rates:
        amount = required_text(rate['amount'],'API rate',20)
        if not re.fullmatch(r'\d+(?:\.\d+)?',amount):
            raise ValueError('Write the API rate as a nonnegative decimal, with the currency and unit in their own fields')
        panels.append(rate_panel(rate,rate['kind'],799))
    note = ''
    targets = {'input','output'}
    if 'note' in shot:
        one_line(shot['note'],1330,41,700,'API price note')
        note = f'<div class="pane price-note"><span class="label">标准 API</span><span class="description">{mark("note",shot["note"])}</span></div>'
        targets.add('note')
    return '<div class="price-grid">'+''.join(panels)+'</div>'+note, targets


def promotional_pricing(card):
    if card['rates'][0]['beat'] == card['rates'][1]['beat']:
        raise ValueError('Give the input and output price cards separate narration cues')
    mascot = card.get('mascot')
    width = 1292 if mascot else 1628
    chips = [b['label'] for b in card['brands']]
    brand_width = sum(one_line(text,width,30,700,'Price brand')+34 for text in chips)
    brand_width += one_line(card['model'],width,38,750,'Price model') + 18*len(chips)
    if brand_width>width:
        raise ValueError('Price brand and model do not fit one line')
    brand = ''.join(f'<span class="promo-chip">{E(text)}</span>' for text in chips)
    panels = ''.join(rate_panel(rate,rate['beat'],(width-30)/2,prefix=True) for rate in card['rates'])
    deadline = card['deadline']
    label_width = one_line(deadline['label'],width,29,700,'Price deadline label')
    one_line(deadline['text'],width-label_width-118,41,700,'Price deadline')
    close = (f'<div class="pane price-note"><span class="label">{E(deadline["label"])}</span>'
             f'<span class="description">{mark(deadline["beat"],deadline["text"])}</span></div>')
    terms = ''
    if card.get('terms'):
        lines = measured_text(card['terms'],width-12,29,600)['lines']
        if len(lines)>2:
            raise ValueError('Price terms need more than two lines; split the shot instead of reducing the type')
        terms = '<p class="promo-terms">'+''.join(f'<span>{E(line)}</span>' for line in lines)+'</p>'
    portrait = (f'<img class="promo-mascot" data-reveal-cue="{mascot["beat"]}" '
                f'src="assets/miejiang/{E(mascot["file"],quote=True)}" alt="咩酱">' if mascot else '')
    return (f'<div class="promo-grid{" has-mascot" if mascot else ""}"><div class="promo-offer">'
            f'<div class="promo-brand">{brand}<b>{E(card["model"])}</b></div>'
            f'<div class="price-grid">{panels}</div>{close}{terms}</div>{portrait}</div>')


def text_flow(shot, locate):
    paragraphs = screen_body({'body':shot['body']})
    measured = [measured_text(p,1608,40,600) for p in paragraphs]
    lines = [line for p in measured for line in p['lines']]
    if len(lines)*64+(len(paragraphs)-1)*34 > 640:
        raise ValueError('Text exceeds the approved safe area; split the shot without shrinking text')
    beats = resolve_beats(shot,locate)
    want = {b['target'] for b in beats}
    pattern = re.compile('|'.join(map(re.escape, sorted(want,key=lambda text:(-len(text),text))))) if want else None
    seen = []

    def line_html(line):
        if not pattern:
            return E(line)
        start = 0
        parts = []
        for m in pattern.finditer(line):
            parts.extend([E(line[start:m.start()]),mark(m[0],m[0])])
            seen.append(m[0])
            start=m.end()
        parts.append(E(line[start:]))
        return ''.join(parts)

    body = '<div class="plain-copy">'+''.join(
        '<p>'+''.join(f'<span class="plain-line">{line_html(line) or "&#8203;"}</span>' for line in p['lines'])+'</p>'
        for p in measured)+'</div>'
    if sorted(seen)!=sorted(want):
        raise ValueError('Each text highlight must appear exactly once on a single measured line')
    return body,beats


def evidence_image(shot, asset, dimensions):
    validate_crop(shot,dimensions)
    one_line(shot['source'],1320,28,650,'Evidence source and metric')
    findings = shot['findings']
    if not isinstance(findings,list) or not 1<=len(findings)<=2:
        raise ValueError('Use one or two concise readouts above the full-width evidence image')
    keys,targets = [],set()
    for item in findings:
        if (not isinstance(item,dict) or set(item)-{'id','label','value','detail'} or
                not re.fullmatch(r'[a-z][a-z0-9-]{0,39}',item.get('id','')) or
                item['id'].endswith('-detail') or item['id'] in targets):
            raise ValueError('Every evidence readout needs a unique lowercase id, label and value')
        target = item['id']
        w = one_line(item['label'],595,48,750,'Evidence label')+one_line(item['value'],595,49,800,'Evidence value')+20
        detail = ''
        targets.add(target)
        if 'detail' in item:
            w += one_line(item['detail'],590,35,650,'Evidence detail')+20
            detail = f'<span class="key-detail">{mark(target+"-detail",item["detail"])}</span>'
            targets.add(target+'-detail')
        if w>796:
            raise ValueError('Evidence model, value and detail do not fit the readout row')
        keys.append(f'<div class="key"><span class="key-name">{E(item["label"])}</span>'
                    f'<strong class="number">{mark(target,item["value"])}</strong>{detail}</div>')
    crop = shot['crop']
    regions = shot.get('focus_regions',{})
    if not isinstance(regions,dict) or set(regions)-targets:
        raise ValueError('Evidence focus regions must target visible readouts')
    groups = []
    for target, boxes in regions.items():
        if not isinstance(boxes,list) or not 1<=len(boxes)<=3:
            raise ValueError('An evidence focus uses one to three visible rectangles')
        outlines = []
        for box in boxes:
            x,y,w,h = rect(box,'Evidence focus')
            if not contains(crop,box,margin=4):
                raise ValueError('Evidence focus is outside the readable crop')
            outlines.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="4"/>')
        groups.append(f'<g class="plot-focus" data-plot-focus="{target}">{"".join(outlines)}</g>')
    view_box = ' '.join(map(str,crop))
    keep = E(json.dumps(shot['preserve'],ensure_ascii=False),quote=True)
    alt = E(shot['alt'],quote=True)
    width,height = dimensions
    source = E(shot['source'])
    note = '原图全幅' if crop == [0,0,width,height] else '原图局部放大'
    return (f'<div class="dense-evidence"><p class="evidence-meta"><span>{source}</span><span>{note}</span></p>'
            f'<div class="evidence-keys">{"".join(keys)}</div>'
            f'<svg class="evidence-chart" viewBox="{view_box}" aria-label="{alt}" role="img" data-preserve="{keep}">'
            f'<image href="{E(asset,quote=True)}" width="{width}" height="{height}" data-layout-allow-overflow '
            f'data-layout-reason="Show only the approved viewport of the complete evidence asset"/>{"".join(groups)}</svg></div>'), targets


def resolve_beats(shot, locate, targets=None, *, allow_text=False):
    plan = shot.get('beats',[])
    keys={'target','cue'}
    allowed=keys|({'text'} if allow_text else set())
    if not isinstance(plan,list) or any(not isinstance(b,dict) or not keys<=set(b)<=allowed for b in plan):
        raise ValueError('Every body beat needs a visible target and a spoken cue')
    beats = []
    for beat in plan:
        target = required_text(beat['target'],'Body emphasis target',160)
        if targets is not None and target not in targets:
            raise ValueError(f'Unknown body emphasis target: {target}')
        beats.append(dict(target=target,time=locate(required_text(beat['cue'],'Body narration cue',160))))
    if any(a['time']>=b['time'] for a,b in zip(beats,beats[1:])):
        raise ValueError('Body beats must follow narration order')
    return beats


def ranking(shot):
    rows = shot['rows']
    if not isinstance(rows,list) or len(rows)!=3:
        raise ValueError('The registered ranking layout needs exactly three rows')
    source = required_text(shot['source'],'Ranking source',100)
    metric = required_text(shot['metric'],'Ranking metric',100)
    snapshot = required_text(shot['snapshot'],'Ranking edition or snapshot date',40)
    basis = source+'｜'+metric
    source_width = one_line(basis,1560,34,700,'Ranking source and metric')
    if source_width+one_line(snapshot,600,29,650,'Ranking snapshot')+24>1628:
        raise ValueError('Ranking source, metric and snapshot do not fit together')
    score_label = shot.get('score_label','综合分')
    one_line(score_label,190,31,700,'Ranking score heading')
    targets,content = set(),[]
    previous = 0
    for row in rows:
        required = {'id','rank','model','score'}
        if not isinstance(row,dict) or not required<=row.keys()<=required|{'tier'}:
            raise ValueError('Ranking rows need id, rank, model, score and an optional tier')
        target = row['id']
        if (not isinstance(target,str) or not re.fullmatch(r'[a-z][a-z0-9-]{0,39}',target) or target in targets):
            raise ValueError('Give every rank row a unique lowercase id, including ties')
        rank = row['rank']
        if type(rank) is not int or not 1<=rank<=999 or rank<previous:
            raise ValueError('Use positive source ranks in original order; retain ties and gaps')
        previous = rank
        targets.add(target)
        model = required_text(row['model'],'Ranked model',80)
        model_width = one_line(model,1120,64,800,'Ranked model')
        tier = ''
        if 'tier' in row:
            tier_text = '('+required_text(row['tier'],'Ranking tier',24)+')'
            one_line(tier_text,1120,34,700,'Ranking tier')
            if model_width+len(tier_text)*20.5+25>1120:
                raise ValueError('Ranked model and its tier do not fit one row')
            tier = f'<span class="rank-tier">{E(tier_text)}</span>'
        score = required_text(row['score'],'Ranking score',12)
        if not re.fullmatch(r'-?\d+(?:\.\d+)?',score):
            raise ValueError('Use the source numeric score as text and put the unit in the score heading')
        one_line(score,190,85,800,'Ranking score')
        content.append(f'<li class="pane rank-row" value="{rank}" data-rate-focus="{target}">'
                       f'<span class="rank-no">{rank:02d}</span><div class="rank-model">{E(model)}{tier}</div>'
                       f'<strong class="rank-score">{E(score)}</strong></li>')
    return (f'<p class="rank-source"><strong>{E(basis)}</strong><span>{E(snapshot)}</span></p>'
            f'<div class="rank-head"><span>名次</span><span>模型与档位</span><span>{E(score_label)}</span></div>'
            f'<ol class="rank-list">{"".join(content)}</ol>'
            '<p class="rank-foot">榜单节选 · 按原榜顺序显示</p>'), targets


def item_marks(shot, layout):
    exact={}
    for beat in shot.get('beats',[]):
        if 'text' not in beat:
            continue
        target=beat['target']
        phrase=required_text(beat['text'],'Card emphasis text',100)
        blocks=[b for b in layout['blocks'] if b['key'] in {target+'-title',target+'-body'}]
        matches=[b for b in blocks for line in b['lines'] for _ in range(line.count(phrase))]
        if len(matches)!=1:
            raise ValueError('Card emphasis text must appear exactly once on a single line in the chosen card')
        for b in blocks:
            b['beat']=target if b is matches[0] else None
        exact[matches[0]['key']]=phrase
    return exact


def shared_slots(shot, sid, page_no, body, beats, extra_style=''):
    category = shot.get('category','资讯')
    category_width = one_line(category,250,30,800,'Story category')
    one_line(shot['title'],1420-category_width,61,800,'Story title')
    return dict(id=sid,layout=shot['template'],title=E(shot['title']),category=E(category),page_no=E(page_no),body=body,
                style=extra_style+(BASE/'body.css').read_text(encoding='utf-8'), motion=(BASE/'body-motion.js').read_text(encoding='utf-8'),
                beats=json.dumps(beats).replace('</','<\\/'))


def editorial_slots(shot, sid, page_no, locate, duration, screen, focus, layout):
    kind = shot['template']
    style = ''
    if kind=='text':
        body,beats = text_flow(shot,locate)
    elif kind=='pricing':
        body = promotional_pricing(shot['card'])
        beats = [dict(target=b['id'],time=b['start']) for b in focus]
    else:
        if layout['character']:
            layout['character']['backdrop']=False
        _,body,_ = adaptive_markup(sid,screen,duration,focus,layout,exact_marks=item_marks(shot,layout))
        style = (ADAPTIVE/'adaptive.css').read_text(encoding='utf-8')+'\n'
        beats = [dict(target=b['id'],time=b['start']) for b in focus]
    return shared_slots(shot,sid,page_no,body,beats,style)


def body_slots(shot, sid, page_no, asset, dimensions, locate):
    kind = shot['template']
    if kind in BODY_MEDIA:
        required_text(shot.get('alt'),'Image description',400)
    if kind in ('illustration', 'miejiang-paper'):
        body,targets = illustration(shot,asset)
    elif kind=='api-pricing':
        body,targets = api_pricing(shot)
    elif kind=='ranking':
        body,targets = ranking(shot)
    else:
        body,targets = evidence_image(shot,asset,dimensions)
    style = (BASE / 'body-miejiang-paper.css').read_text(encoding='utf-8') if kind == 'miejiang-paper' else ''
    return shared_slots(shot,sid,page_no,body,resolve_beats(shot,locate,targets),style)
