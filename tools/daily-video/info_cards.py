"""Authored information cards; all production beats use aligned narration cues."""
import html
import math
import re
import shutil
from pathlib import Path
from urllib.parse import urlparse
from common import ROOT, VIDEO, chars, digest, read, write

CONSERVATIVE_STICKERS = ROOT / 'brand/miejiang/approved/conservative-stickers-v1'
STICKERS = CONSERVATIVE_STICKERS / 'chibi'
STICKER_FILES = ('01-good-deal.png', '02-received.png', '03-thumbs-up.png', '04-thinking.png',
                 '05-caution.png', '06-shocked.png', '07-thank-you.png', '08-goodbye.png')
BRANDS = ROOT / 'brand/providers'
STYLE = VIDEO / 'templates/info-cards/cards.css'


def registered_brand(asset_id):
    if not isinstance(asset_id, str) or not re.fullmatch('[a-z][a-z0-9-]{0,79}', asset_id):
        raise ValueError('Brand icon must reference a stable registry asset ID')
    registry = read(BRANDS / 'manifest.json')
    records = [r for r in registry['assets'] if r.get('id') == asset_id]
    if len(records) != 1:
        raise ValueError('Brand asset must have exactly one registered identity')
    record = records[0]
    text(record.get('brand'), 'registered brand identity', 100)
    if record.get('role') not in ('platform', 'provider', 'product'):
        raise ValueError('Brand registry requires its identity role')
    if record.get('status') == 'text_fallback' and not record.get('file'):
        return record, None
    if record.get('status') != 'available':
        raise ValueError('Brand image is not registered as available; use its text label')
    relative = record.get('file')
    if not isinstance(relative, str) or not relative or Path(relative).is_absolute() or '..' in Path(relative).parts:
        raise ValueError('Brand asset path must stay inside brand/providers')
    source = (BRANDS / relative).resolve()
    if not source.is_relative_to(BRANDS.resolve()) or not source.is_file():
        raise ValueError('Brand asset path must resolve to an existing file inside brand/providers')
    if source.suffix.lower() not in ('.ico', '.png', '.jpg', '.jpeg', '.webp', '.svg'):
        raise ValueError('Brand registry must reference a supported local image')
    for key in ('source_page', 'download_url'):
        origin = urlparse(text(record.get(key), 'brand ' + key, 2000))
        if origin.scheme != 'https' or not origin.hostname or origin.username or origin.password:
            raise ValueError('Brand registry requires traceable public HTTPS origins')
    text(record.get('retrieved_at'), 'brand retrieval date/time', 50)
    if not isinstance(record.get('sha256'), str) or not re.fullmatch('[0-9a-f]{64}', record['sha256']) or digest(source) != record['sha256']:
        raise ValueError('Brand registry SHA-256 must match the unchanged local original')
    return record, source


def brand_file(brand):
    if not brand.get('icon'):
        return None
    record, source = registered_brand(brand['icon'])
    return f'brands/{record["id"]}{source.suffix.lower()}' if source else None


def brand_records(cards):
    return {b['icon']: registered_brand(b['icon'])[0] for c in cards for b in c['brands'] if b.get('icon')}


def text(value, label, limit=60):
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ValueError(f'Card {label} must be nonempty text, at most {limit} characters')
    return value


def number(value, label, low=0, high=100):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not low <= value <= high:
        raise ValueError(f'Card {label} must be a finite number in {low}..{high}')
    return value


def validate_card(card, narration=None):
    if not isinstance(card, dict) or card.get('type') not in ('pricing', 'conditions', 'comparison'):
        raise ValueError('Card type must be pricing|conditions|comparison')
    if set(card) & {'start', 'end', 'duration', 'sec'}:
        raise ValueError('Card timing comes only from aligned narration cues')
    beats = card.get('beats')
    if not isinstance(beats, list) or not 1 <= len(beats) <= 6:
        raise ValueError('Card needs 1..6 narration cue beats')
    ids = []
    for beat in beats:
        if not isinstance(beat, dict) or set(beat) != {'id', 'cue'}:
            raise ValueError('Card beats accept only id and cue; estimated/explicit seconds are forbidden')
        bid = text(beat['id'], 'beat id', 32)
        if not re.fullmatch('[a-z][a-z0-9-]*', bid) or bid in ids:
            raise ValueError('Card beat IDs must be unique lowercase names')
        cue = chars(text(beat['cue'], 'cue', 160))
        if not cue:
            raise ValueError('Card cue must contain spoken characters')
        if narration is not None and chars(narration).count(cue) != 1:
            raise ValueError('Card cue must occur exactly once in its segment narration')
        ids.append(bid)

    used = set()

    def focused(part):
        if set(part) & {'start', 'end', 'duration', 'sec'}:
            raise ValueError('Card timing comes only from aligned narration cues')
        if part.get('beat') not in ids:
            raise ValueError('Every card content block must reference a declared beat')
        used.add(part['beat'])

    brands = card.get('brands')
    if not isinstance(brands, list) or not 1 <= len(brands) <= 2:
        raise ValueError('Card needs 1..2 brand labels')
    for brand in brands:
        text(brand.get('label'), 'brand label', 28)
        if brand.get('icon') is not None:
            registered_brand(brand['icon'])
    if card.get('brand_beat') is not None:
        focused({'beat': card['brand_beat']})
    if 'terms' in card:
        text(card['terms'], 'terms', 60)

    if card['type'] == 'pricing':
        text(card.get('model'), 'model', 36)
        rates = card.get('rates')
        if not isinstance(rates, list) or len(rates) != 2 or [r.get('kind') for r in rates] != ['input', 'output']:
            raise ValueError('Pricing cards require separate input and output rates, in that order')
        for rate in rates:
            focused(rate)
            for key, limit in (('label', 8), ('amount', 12), ('currency', 6), ('unit', 28)):
                text(rate.get(key), key, limit)
            if not re.fullmatch(r'[0-9]+(?:\.[0-9]+)?', rate['amount']):
                raise ValueError('Price amount must use Arabic digits and an optional decimal point')
        deadline = card['deadline']
        focused(deadline)
        text(deadline.get('label'), 'deadline label', 12)
        text(deadline.get('text'), 'deadline text', 28)
    elif card['type'] == 'conditions':
        for name in ('date', 'quota', 'coverage'):
            focused(card[name])
            text(card[name].get('label'), name + ' label', 14)
        for key, limit in (('month', 8), ('day', 2)):
            text(card['date'].get(key), key, limit)
        if not re.fullmatch('[0-9]{1,2}', card['date']['day']) or not 1 <= int(card['date']['day']) <= 31:
            raise ValueError('Calendar day must use Arabic digits in 1..31')
        for key, limit in (('value', 14), ('condition', 18)):
            text(card['quota'].get(key), key, limit)
        cover = card['coverage']
        for key, limit in (('applicant', 10), ('limit_label', 18), ('result', 32)):
            text(cover.get(key), key, limit)
        count = cover.get('collaborators')
        if isinstance(count, bool) or not isinstance(count, int) or not 0 <= count <= 2:
            raise ValueError('Coverage drawing supports 0..2 optional collaborators')
        if card.get('mascot'):
            raise ValueError('Conditions cards reserve their space for eligibility; omit the mascot')
    else:
        basis = card['basis']
        for key in ('population', 'measure', 'window', 'unit'):
            text(basis.get(key), 'comparison ' + key, 38)
        text(card.get('group_label'), 'group label', 24)
        maximum = number(card.get('axis_max'), 'axis maximum', .001, 1000000)
        rows = card.get('rows')
        if not isinstance(rows, list) or not 2 <= len(rows) <= 3:
            raise ValueError('Comparison cards support 2..3 rows on one shared basis')
        for row in rows:
            focused(row)
            text(row.get('label'), 'row label', 22)
            number(row.get('value'), 'row value', 0, maximum)
            if any(k in row for k in ('window', 'unit', 'population', 'measure')):
                raise ValueError('Comparison rows inherit one shared basis; separate different windows')
        extra = card['supplement']
        focused(extra)
        for key, limit in (('label', 18), ('model', 24), ('value', 14), ('unit', 8), ('window', 30)):
            text(extra.get(key), 'supplement ' + key, limit)
    mascot = card.get('mascot')
    if mascot:
        if mascot.get('file') not in STICKER_FILES:
            raise ValueError('Use only the eight approved transparent Miejiang stickers')
        focused(mascot)
    if set(ids) != used:
        raise ValueError('Every card beat must control visible card content')
    return card


def card_text(card):
    """Only text actually painted in the card, used by claim validation."""
    validate_card(card)
    output = [b['label'] for b in card['brands']]
    if card['type'] == 'pricing':
        output.append(card['model'])
        for r in card['rates']:
            output += [r['label'], r['currency'] + r['amount'], r['unit']]
        output += [card['deadline']['label'], card['deadline']['text']]
    elif card['type'] == 'conditions':
        for name, keys in [('date', ('label', 'month', 'day')), ('quota', ('label', 'value', 'condition')),
                           ('coverage', ('label', 'applicant', 'limit_label', 'result'))]:
            output += [card[name][key] + ('日' if name == 'date' and key == 'day' else '') for key in keys]
    else:
        output += [card['basis'][k] for k in ('population', 'measure', 'window')]
        output.append(card['group_label'])
        for r in card['rows']:
            output += [r['label'], f"{r['value']:g}{card['basis']['unit']}"]
        output += [card['supplement'][k] for k in ('label', 'model')]
        output += [card['supplement']['value'] + card['supplement']['unit'], card['supplement']['window']]
    if card.get('terms'):
        output.append(card['terms'])
    return output


def aligned_beats(scene, timing):
    card = validate_card(scene['screen']['card'])
    lo, hi = scene['character_range']
    segment = timing['characters'][lo:hi]
    validate_card(card, segment)
    output = []
    for beat in card['beats']:
        index = lo + segment.index(chars(beat['cue']))
        start = timing['character_starts'][index] - scene['start']
        if not -.001 <= start < scene['duration']:
            raise ValueError('Card cue does not fit the locked scene clock')
        output.append({'id': beat['id'], 'start': round(max(0, start), 4)})
    if any(a['start'] >= b['start'] for a, b in zip(output, output[1:])):
        raise ValueError('Card beats must follow narration order with distinct aligned starts')
    for i, beat in enumerate(output):
        beat['end'] = output[i + 1]['start'] if i + 1 < len(output) else scene['duration']
    return output


def asset_sources(cards):
    paths = {}
    for card in cards:
        validate_card(card)
        for brand in card['brands']:
            if brand.get('icon'):
                record, source = registered_brand(brand['icon'])
                if source:
                    paths[f'brands/{record["id"]}{source.suffix.lower()}'] = source
        if card.get('mascot'):
            name = card['mascot']['file']
            paths[f'miejiang/{name}'] = STICKERS / name
    return paths


def prepare_card_assets(root, cards):
    for relative, source in asset_sources(cards).items():
        target = root / 'assets' / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.resolve() != target.resolve():
            shutil.copy2(source, target)
    if cards or (root / 'brand-assets.json').exists():
        records = brand_records(cards)
        entries = []
        for aid, record in records.items():
            relative = brand_file({'icon': aid})
            entries.append({'record': record, 'copied_file': 'assets/' + relative if relative else None})
        write(root / 'brand-assets.json', {'status': 'pending_review', 'registry': 'brand/providers/manifest.json',
                                         'assets': entries})


def card_input_hashes(data):
    segments = data.get('scenes',[]) if data.get('mode')=='explainer' else [data.get('intro', {}), *data.get('stories', []), data.get('advert', {})]
    cards = [s['screen']['card'] for s in segments if s.get('screen', {}).get('card')]
    return {'sources': {name: digest(path) for name, path in asset_sources(cards).items()},
            'registry_records': digest(brand_records(cards))}


def card_markup(card, focus, duration, sid='card'):
    validate_card(card)
    if [b['id'] for b in focus] != [b['id'] for b in card['beats']]:
        raise ValueError('Cards require a resolved aligned beat clock (or explicit silent template clock)')
    if any(not 0 <= b['start'] < b['end'] <= duration for b in focus):
        raise ValueError('Card beat must fit the scene clock')
    e = html.escape

    initial={beat['id']:int(beat['start']==0) for beat in focus}
    def attr(part):
        return f'data-card-beat="{part["beat"]}" data-card-initial="{initial.get(part["beat"],0)}"'

    chips = []
    for brand in card['brands']:
        filename = brand_file(brand)
        icon = f'<img src="assets/{filename}" alt="">' if filename else ''
        registry_id = f' data-brand-asset="{e(brand["icon"], quote=True)}"' if brand.get('icon') else ''
        chips.append(f'<span class="chip"{registry_id}>{icon}{e(brand["label"])}</span>')
    brand_attr = attr({'beat': card['brand_beat']}) if card.get('brand_beat') else ''
    brand_line = f'<div class="brand-line" {brand_attr}>{"".join(chips)}'
    kind = card['type']
    if kind == 'pricing':
        brand_line += f'<span class="model">{e(card["model"])}</span></div>'
        tiles = []
        for rate in card['rates']:
            tiles.append(f'<div class="price-tile sketch-box" {attr(rate)}><span class="kind mk">{e(rate["label"])}</span><div class="amount"><small>{e(rate["currency"])}</small>{e(rate["amount"])}</div><div class="unit">{e(rate["unit"])}</div></div>')
        gap = '<div class="tile-gap" aria-hidden="true"><svg viewBox="0 0 30 260"><path d="M15 6c-3 40 4 82 0 124s3 86-1 124"/></svg></div>'
        deadline = card['deadline']
        body = f'<div class="tiles">{gap.join(tiles)}</div><div class="deadline" {attr(deadline)}><span class="stamp">{e(deadline["label"])} <b class="mk">{e(deadline["text"])}</b></span></div>'
    elif kind == 'conditions':
        brand_line += '</div>'
        date, quota, cover = card['date'], card['quota'], card['coverage']
        person = '<svg viewBox="0 0 96 100"><circle cx="48" cy="28" r="20"/><path d="M12 96c2-30 18-44 36-44s34 14 36 44z"/></svg>'
        optional = ''.join(f'<div class="person opt">{person}</div>' for _ in range(cover['collaborators']))
        people = f'<div class="person main">{person}{e(cover["applicant"])}</div>'
        if cover['collaborators']:
            people += f'<div class="plus">+</div><div class="bracket"><div class="pair">{optional}</div><span class="tag mk">{e(cover["limit_label"])}</span></div>'
        else:
            people += f'<span class="tag">{e(cover["limit_label"])}</span>'
        # Runtime snapshots verified separate glyphs; only these large inline markers have intersecting font rectangles.
        marker_intent = 'data-layout-allow-overlap data-layout-reason="Verified adjacent-row glyph separation; large inline marker font rectangles overlap leading only"'
        body = f'''<div class="calendar sketch-box" {attr(date)}><div class="head">{e(date['label'])}</div><div class="month">{e(date['month'])}</div><div class="day"><span class="mk" {marker_intent}>{e(date['day'])}</span><span style="font-size:80px">日</span></div><div class="tear"></div></div>
<div class="cond quota sketch-box" {attr(quota)}><div class="label">{e(quota['label'])}</div><div class="big"><span class="mk" {marker_intent}>{e(quota['value'])}</span><em>{e(quota['condition'])}</em></div></div>
<div class="cond cover sketch-box" {attr(cover)}><div class="label">{e(cover['label'])}</div><div class="people">{people}<div class="result"><span class="arrow">→</span><b>{e(cover['result'])}</b></div></div></div>'''
    else:
        basis, extra = card['basis'], card['supplement']
        brand_line += '</div>'
        basis_line = f'<div class="basis">{e(basis["population"])} · {e(basis["measure"])}</div>'
        rows = []
        for row in card['rows']:
            width = row['value'] / card['axis_max'] * 640
            rows.append(f'<div class="name" {attr(row)}>{e(row["label"])}</div><div class="track" {attr(row)}><div class="fill" style="width:{width:g}px"></div><div class="val" style="left:{width + 20:g}px">{row["value"]:g}{e(basis["unit"])}</div></div>')
        axis = ''.join(f'<span style="left:{30 + i * 320}px">{card["axis_max"] * i / 2:g}{e(basis["unit"])}</span>' for i in range(3))
        body = f'''{basis_line}<div class="group-a sketch-box"><span class="group-tag">{e(card['group_label'])}</span><div class="window">{e(basis['window'])}</div><div class="bars">{''.join(rows)}<div class="axis">{axis}</div></div></div>
<div class="group-b sketch-box" {attr(extra)}><span class="group-tag">{e(extra['label'])}</span><div class="model">{e(extra['model'])}</div><div class="pct"><span class="mk" data-layout-allow-overlap data-layout-reason="Verified model/value/window glyph separation; large percentage marker font rectangles intersect adjacent leading only">{e(extra['value'])}{e(extra['unit'])}</span></div><div class="scope">{e(extra['window'])}</div></div>'''
    mascot = card.get('mascot')
    if mascot:
        body += f'<div class="mascot" data-card-reveal="{mascot["beat"]}" data-card-reveal-initial="{initial.get(mascot["beat"],0)}"><img src="assets/miejiang/{mascot["file"]}" alt="咩酱"></div>'
    if card.get('terms'):
        body += f'<div class="card-terms">{e(card["terms"])}</div>'
    classes = {'pricing': 's1', 'conditions': 's2', 'comparison': 's3'}
    markup = f'<div class="info-card {classes[kind]}" data-card-type="{kind}" data-card-scene="{sid}"><div class="card-body">{brand_line}{body}</div></div>'
    tweens = []
    for beat in focus:
        selector = f'[data-card-scene="{sid}"] [data-card-beat="{beat["id"]}"]'
        if f'data-card-beat="{beat["id"]}"' in markup:
            if beat['start']>0:tweens.append(f'tl.set(\'{selector}\',{{"--card-active":1}},{beat["start"]});')
            if beat['end'] < duration:
                tweens.append(f'tl.set(\'{selector}\',{{"--card-active":0}},{beat["end"]});')
        if mascot and mascot['beat'] == beat['id']:
            reveal = f'[data-card-scene="{sid}"] [data-card-reveal="{beat["id"]}"]'
            if beat['start']>0:tweens.append(f'tl.set(\'{reveal}\',{{opacity:1}},{beat["start"]});')
    return markup, tweens
