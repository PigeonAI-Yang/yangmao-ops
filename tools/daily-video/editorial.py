"""Source and editorial checks; these never assert independent fact verification."""
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import re
from urllib.parse import urlparse
from zoneinfo import ZoneInfo
from common import caption_texts, chars, narration_paragraphs
from terminal import screen_body, media_only
from info_cards import validate_card
from adaptive import validate_adaptive

ZONE = ZoneInfo('Asia/Shanghai')
REPO = Path(__file__).resolve().parents[2]


def timestamp(value):
    result = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
    if result.tzinfo is None:
        raise ValueError('Timestamps require an explicit timezone')
    return result


def temporal_bounds(value):
    """Conservative UTC bounds, preserving the authored date/range precision."""
    if isinstance(value, dict):
        if not value.get('original'):
            raise ValueError('Imprecise temporal evidence needs its original wording')
        precision = value.get('precision')
        if precision == 'range':
            if (all(isinstance(value.get(k), str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}', value[k])
                    for k in ('start', 'end')) and value['start'] > value['end']):
                raise ValueError('Temporal date range is reversed')
            def endpoint(key):
                item = value[key]
                if isinstance(item, str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}', item):
                    return {'precision': 'date', 'value': item,
                            'timezone': value.get('timezone'), 'original': item}
                return item
            low, _ = temporal_bounds(endpoint('start'))
            _, high = temporal_bounds(endpoint('end'))
            if low > high:
                raise ValueError('Temporal range is reversed')
            return low, high
        if precision != 'date':
            raise ValueError('Temporal precision must be date or range')
        day = date.fromisoformat(value['value'])
        zone = value.get('timezone')
    elif isinstance(value, str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}', value):
        day, zone = date.fromisoformat(value), None
    else:
        point = timestamp(value).astimezone(timezone.utc)
        return point, point
    start = datetime.combine(day, datetime.min.time())
    if zone:
        if re.fullmatch(r'[+-]\d{2}:\d{2}', zone):
            tz = timestamp('2000-01-01T00:00:00' + zone).tzinfo
        else:
            tz = ZoneInfo(zone)
        return (start.replace(tzinfo=tz).astimezone(timezone.utc),
                (start + timedelta(days=1)).replace(tzinfo=tz).astimezone(timezone.utc))
    # Unknown timezone: UTC+14 to UTC-12, not an invented source timezone.
    return ((start - timedelta(hours=14)).replace(tzinfo=timezone.utc),
            (start + timedelta(days=1, hours=12)).replace(tzinfo=timezone.utc))


def edition_window(data, now, warnings):
    edition = date.fromisoformat(data['edition_date'])
    context = data.get('edition_context')
    if not context:
        if edition != now.astimezone(ZONE).date():
            raise ValueError('An edition must use the current Beijing date; historical remakes need explicit edition_context')
        return now
    if (context.get('type') != 'historical_remake' or not context.get('reason')
            or context.get('original_edition_date') != data['edition_date']
            or not context.get('cutoff_evidence')
            or edition >= now.astimezone(ZONE).date()):
        raise ValueError('Historical remakes require a past original edition date, a reason and retained cutoff evidence')
    cutoff = timestamp(context['original_research_cutoff'])
    if cutoff.astimezone(ZONE).date() != edition or cutoff > now:
        raise ValueError('Historical research cutoff must belong to the original edition and cannot be future')
    label = context.get('label', '')
    if (data['edition_date'] not in label or not any(word in label for word in ('重制','重製'))
            or label not in visible_segment(data, data['intro'])):
        raise ValueError('Show the original edition date and remake label in the opening')
    warnings.append('Historical remake: news eligibility uses the disclosed original research cutoff; verification and offer validity still use the real current time.')
    return cutoff


def news_window(story, verified, cutoff, now, visible, warnings):
    low, high = temporal_bounds(story['source']['published_at'])
    imprecise = low != high
    # Reading the announcement establishes that it already existed, not its exact publication instant.
    high = min(high, verified.astimezone(timezone.utc))
    if low > high or low > now + timedelta(minutes=5):
        raise ValueError(f"{story['id']}: publication and actual verification times conflict")
    boundary = cutoff - timedelta(hours=72)
    if high < boundary or low > cutoff + timedelta(minutes=5):
        raise ValueError(f"{story['id']}: news must belong to the edition's 72-hour window")
    if imprecise:
        context = story.get('dated_context', '')
        if not context or context not in visible:
            raise ValueError(f"{story['id']}: imprecise publication needs visible dated context")
    if low < boundary:
        if not imprecise:
            raise ValueError(f"{story['id']}: news must be dated within the last 72 hours")
        warnings.append(f"{story['id']}: publication range crosses the freshness boundary; dated reporting only, not latest-news precision")
    if cutoff - low > timedelta(hours=24) and not story.get('freshness_note'):
        raise ValueError(f"{story['id']}: older or uncertain news needs an explicit date/context note")


def archived_observation(data, story, now, visible, warnings):
    """Check an actual retained primary artifact, never promote rereading to online verification."""
    source = story['source']
    if (data.get('edition_context', {}).get('type') != 'historical_remake'
            or story['kind'] != 'news'
            or story.get('temporal_treatment') != 'archived_announcement'):
        raise ValueError('Archived announcements are historical news only, never current deals')
    context, attribution = story.get('dated_context', ''), source.get('attribution', '')
    if any(not text or text not in story['narration'] or text not in visible for text in (context, attribution)):
        raise ValueError('Archived news must name the announcement date and source in narration and visible text')
    if source.get('verified_at') is not None:
        raise ValueError('Archive rereading must not be labeled verified_at; preserve retrieval evidence separately')
    archive = source['archive']
    relative = Path(archive['file'])
    path = (REPO / relative).resolve()
    if relative.is_absolute() or not path.is_relative_to((REPO / 'docs/operations/sources').resolve()):
        raise ValueError('Archive evidence must be a retained file inside docs/operations/sources')
    if not path.is_file() or path.suffix.lower() not in ('.json', '.txt', '.md', '.html'):
        raise ValueError('Retained textual announcement evidence is missing')
    blob = path.read_bytes()
    if hashlib.sha256(blob).hexdigest() != archive.get('sha256'):
        raise ValueError('Retained announcement hash mismatch')
    text = blob.decode('utf-8-sig')
    if path.suffix.lower() == '.json':
        def strings(item):
            if isinstance(item, str):
                yield item
            elif isinstance(item, dict):
                for value in item.values():
                    yield from strings(value)
            elif isinstance(item, list):
                for value in item:
                    yield from strings(value)
        text = '\n'.join(strings(json.loads(text)))
    if (source['url'].lower() not in text.lower() or not archive.get('excerpt')
            or archive['excerpt'] not in text):
        raise ValueError('Archive must retain the primary URL and the exact supporting excerpt')
    reread = timestamp(archive['reread_at'])
    if reread > now + timedelta(minutes=5):
        raise ValueError('Archive reread time cannot be future')
    retrieval = archive['retrieval']
    precision = retrieval.get('precision')
    if precision == 'timestamp':
        first = last = timestamp(retrieval['at'])
    elif precision == 'execution_window':
        first, last = timestamp(retrieval['start']), timestamp(retrieval['end'])
        if not retrieval.get('evidence'):
            raise ValueError('Retained execution windows need traceable tool evidence')
    elif precision == 'unknown' and retrieval.get('note'):
        first = last = None
    else:
        raise ValueError('Preserve actual retrieval precision, including explicit unknowns')
    if first is not None and (first > last or last > reread + timedelta(minutes=5)):
        raise ValueError('Original retrieval and archive reread times conflict')
    warnings.append(f"{story['id']}: archived official announcement; reread is not online verification or evidence of current eligibility")
    return last or reread


def visible_screen(screen):
    if not isinstance(screen.get('title'), str) or not screen['title'].strip():
        raise ValueError('A screen title is required')
    if len(screen['title']) > 24 and not screen.get('adaptive'):
        raise ValueError('Shorten the screen title to fit the approved heading')
    body = screen_body(screen)
    return ' '.join([screen['title'], screen.get('category', ''), *body])


def visible_segment(data, segment):
    if 'adaptive' in segment.get('screen', {}):
        if segment.get('visual') or segment['screen'].get('card'):
            raise ValueError('Use only one adaptive/card/media layout per scene')
        validate_adaptive(segment['screen']['adaptive'],segment['narration'])
    if 'card' in segment.get('screen', {}):
        if segment.get('visual'):
            raise ValueError('Information cards cannot also use visual media')
        validate_card(segment['screen']['card'], segment['narration'])
    if not media_only(segment.get('visual')):
        return visible_screen(segment['screen'])
    # In media-only scenes, authored subtitle text is the visible claim surface.
    start = 0
    segments = data['scenes'] if data.get('mode') == 'explainer' else [data['intro'], *data['stories'], data['advert']]
    for candidate in segments:
        if candidate is segment:
            break
        start += len(chars(candidate['narration']))
    end = start + len(chars(segment['narration']))
    texts = caption_texts(data)
    display = data.get('caption_display', texts)
    visible, offset = [], 0
    for spoken, shown in zip(texts, display):
        next_offset = offset + len(chars(spoken))
        if offset < end and next_offset > start:
            visible.append(shown)
        offset = next_offset
    return ' '.join(visible)


def validate_article(data, now):
    errors = []
    try:
        if data.get('schema_version') != 1 or data.get('status') != 'pending_review' or data.get('fixture'):
            raise ValueError('Article outputs require schema_version=1 and pending_review, and cannot be fixtures')
        if data.get('timezone') != 'Asia/Shanghai':
            raise ValueError('Use the Beijing edition timezone')
        caption_texts(data)
        if data.get('article', {}).get('card') or data.get('article', {}).get('adaptive'):
            raise ValueError('Article mode retains full-text prose; information cards are daily segments only')
        if ''.join(screen_body(data['article'])) != data['narration']:
            raise ValueError('Article paragraphs must cover the continuous narration exactly')
        visible_screen(data['article'])
        if not data.get('sources'):
            raise ValueError('An article requires primary source evidence')
        for source in data['sources']:
            parsed = urlparse(source['url'])
            if parsed.scheme != 'https' or not parsed.hostname or source.get('type') != 'primary' or not source.get('evidence'):
                raise ValueError('Read primary HTTPS sources and retain an evidence summary')
            if timestamp(source['verified_at']) > now + timedelta(minutes=5):
                raise ValueError('Article verification timestamps cannot be in the future')
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        errors.append(str(error))
    return {'ok': not errors, 'errors': errors, 'warnings': ['Article demonstration, not a dated news edition or public approval.'],
            'checked_at': now.isoformat(), 'status': 'pending_review'}


def validate_explainer(data, now):
    errors=[]
    try:
        if data.get('schema_version')!=1 or data.get('status')!='pending_review' or data.get('fixture'):
            raise ValueError('Explainers require schema_version=1, pending_review and non-fixture input')
        if data.get('timezone')!='Asia/Shanghai' or not data.get('script_origin'):
            raise ValueError('Record supplied-script origin and the Beijing production timezone')
        if not re.fullmatch('[a-z][a-z0-9-]*',str(data.get('slug',''))):
            raise ValueError('A supplied-script explainer requires a unique lowercase slug')
        datetime.fromisoformat(data['edition_date'])
        caption_texts(data)
        scenes=data['scenes']
        if not isinstance(scenes,list) or not scenes:
            raise ValueError('A supplied-script explainer requires scenes')
        ids=set()
        for scene in scenes:
            sid=scene['id']
            if not isinstance(sid,str) or not re.fullmatch('[a-z][a-z0-9-]*',sid) or sid in ids:
                raise ValueError('Explainer scene IDs must be unique lowercase names')
            ids.add(sid)
            if not scene.get('narration'):
                raise ValueError('Each scene requires its exact narration segment')
            visible=visible_segment(data,scene)
            for claim in scene.get('claims',[]):
                if not claim.get('spoken') or claim['spoken'] not in scene['narration'] or not claim.get('displayed') or claim['displayed'] not in visible:
                    raise ValueError('Explainer claims must match supplied narration and authored visible copy')
        if ''.join(s['narration'] for s in scenes)!=data['narration']:
            raise ValueError('Explainer scene narration must exactly cover the continuous master script')
        for source in data.get('sources',[]):
            parsed=urlparse(source['url'])
            if parsed.scheme!='https' or not parsed.hostname or not source.get('evidence'):
                raise ValueError('Supplied factual sources require HTTPS origin and retained evidence')
    except (ValueError,KeyError,TypeError,AttributeError) as error:
        errors.append(str(error))
    return {'ok':not errors,'errors':errors,'warnings':['Supplied-script explainer; independent visible copy does not change the complete narration. Human factual review remains required.'],
            'checked_at':now.isoformat(),'status':'pending_review'}


def validate_daily(data, now=None):
    """Validate the flat episode schema used by the daily voice/assembly pipeline.

    Daily episodes intentionally do not use the article schema's intro/stories/advert
    tree.  Keep their structural and narration checks here so the generic editorial
    validator cannot reject a valid daily plan for a missing ``stories`` field.
    """
    now = now or datetime.now(ZONE)
    errors, warnings = [], []
    try:
        if data.get('schema_version') != 1 or data.get('mode') != 'daily':
            raise ValueError('Daily episodes require schema_version=1 and mode=daily')
        if data.get('status') != 'pending_review' or data.get('fixture'):
            raise ValueError('Daily episodes require pending_review and cannot be fixtures')
        if data.get('timezone') != 'Asia/Shanghai':
            raise ValueError('Use the Beijing edition timezone')
        date.fromisoformat(str(data['edition_date']))
        approved = data.get('approved_sha256')
        if not isinstance(approved, str) or not re.fullmatch(r'[0-9a-fA-F]{64}', approved):
            raise ValueError('Daily episodes require a 64-character approved_sha256')
        if not isinstance(data.get('narration'), str) or not data['narration'].strip():
            raise ValueError('Daily episodes require narration')
        paragraphs = data.get('paragraphs')
        if not isinstance(paragraphs, list) or not paragraphs:
            raise ValueError('Daily episodes require flat paragraphs')
        narration_paragraphs(data)
        caption_texts(data)
        if data.get('closing_sections') != ['tools', 'community']:
            raise ValueError('Daily episodes require tools and community closing sections')
        pronunciations = data.get('voice_pronunciations', {})
        if not isinstance(pronunciations, dict) or any(
            not isinstance(key, str) or not key.strip() or not isinstance(value, str) or not value.strip()
            for key, value in pronunciations.items()
        ):
            raise ValueError('voice_pronunciations needs an object of exact phrases and spoken forms')
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        errors.append(str(error))
    warnings.append('Daily flat-schema checks do not prove facts, semantic equivalence or human approval.')
    return {'ok': not errors, 'errors': errors, 'warnings': warnings,
            'checked_at': now.isoformat(), 'status': 'pending_review'}


def validate(data, now=None):
    now = now or datetime.now(ZONE)
    if data.get('mode') == 'article':
        return validate_article(data, now)
    if data.get('mode') == 'explainer':
        return validate_explainer(data, now)
    errors, warnings = [], []
    try:
        if data.get('schema_version') != 1 or data.get('timezone') != 'Asia/Shanghai':
            raise ValueError('Use schema_version=1 and timezone=Asia/Shanghai')
        if data.get('status') != 'pending_review':
            raise ValueError('AI outputs must remain pending_review')
        if data.get('fixture'):
            raise ValueError('Workflow fixtures cannot enter the daily production path')
        caption_texts(data)
        cutoff = edition_window(data, now, warnings)
        stories = data['stories']
        deals = [s for s in stories if s.get('kind') == 'deal']
        news = [s for s in stories if s.get('kind') == 'news']
        references = [s for s in stories if s.get('kind') == 'reference']
        if not deals or not news or len(stories) != len(deals) + len(news) + len(references):
            raise ValueError('Need verified offers and major news; select story counts editorially')
        ids, urls = set(), set()
        for story in stories:
            sid = story['id']
            if not isinstance(sid, str) or not sid.replace('-', '').isalnum() or sid in ids:
                raise ValueError('Story IDs must be unique simple names')
            ids.add(sid)
            source = story['source']
            parsed = urlparse(source['url'])
            if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password:
                raise ValueError(f'{sid}: need a public HTTPS source URL')
            if source['url'] in urls:
                raise ValueError(f'{sid}: duplicated source/story')
            urls.add(source['url'])
            if source.get('type') != 'primary' or not source.get('name') or not source.get('evidence'):
                raise ValueError(f'{sid}: read the primary source and retain a factual evidence summary')
            if not story.get('narration') or story['narration'] not in data['narration']:
                raise ValueError(f'{sid}: story narration must occur in the continuous script')
            if not story.get('claims'):
                raise ValueError(f'{sid}: list decision-relevant spoken/displayed claims')
            visible = visible_segment(data, story)
            if source.get('evidence_mode') == 'archived_announcement':
                verified = archived_observation(data, story, now, visible, warnings)
            else:
                if source.get('evidence_mode') not in (None, 'current'):
                    raise ValueError(f'{sid}: unknown source evidence mode')
                verified = timestamp(source['verified_at'])
                if not now - timedelta(hours=24) <= verified <= now + timedelta(minutes=5):
                    raise ValueError(f'{sid}: source verification must be within the last 24 hours')
            for claim in story['claims']:
                if not claim.get('spoken') or claim['spoken'] not in story['narration'] or not claim.get('displayed') or claim['displayed'] not in visible:
                    raise ValueError(f'{sid}: a spoken/displayed claim has no matching authored text')
            if story['kind'] == 'deal':
                for key in ('region', 'currency', 'price', 'billing_period', 'eligibility', 'renewal', 'ends_at', 'status', 'offer_type'):
                    if key not in story or story[key] in ('', None):
                        raise ValueError(f'{sid}: missing {key}')
                if story['status'] != 'current' or story['offer_type'] not in ('limited', 'ongoing'):
                    raise ValueError(f'{sid}: exclude expired/unverified offers')
                if len(story['currency']) != 3 or not story['currency'].isupper():
                    raise ValueError(f'{sid}: currency must be a 3-letter ISO code')
                if story['ends_at'] == 'not_announced':
                    if story['offer_type'] == 'limited':
                        raise ValueError(f'{sid}: limited offers need a verified deadline')
                else:
                    low, high = temporal_bounds(story['ends_at'])
                    if now >= high:
                        raise ValueError(f'{sid}: offer expired')
                    if now >= low:
                        raise ValueError(f'{sid}: offer deadline precision cannot establish current validity; obtain evidence or use dated announcement reporting')
                    if low != high:
                        warnings.append(f'{sid}: deadline retains date/range precision; no exact end time inferred')
                for key in ('price', 'region', 'eligibility'):
                    if str(story[key]) not in visible:
                        raise ValueError(f'{sid}: screen must show {key}')
            elif story['kind'] == 'news':
                news_window(story, verified, cutoff, now, visible, warnings)
                if not story.get('impact'):
                    raise ValueError(f'{sid}: explain who is affected and how')
            else:
                context = story.get('dated_context')
                if not context or context not in visible or not story.get('impact'):
                    raise ValueError(f'{sid}: show the original date or example context and explain the reference')
        ad = data['advert']
        if ad.get('url') != 'https://ymtuan.live' or not ad.get('narration') or ad['narration'] not in data['narration']:
            raise ValueError('The website advert needs matching narration and https://ymtuan.live')
        show_url = ad.get('show_url', True)
        if not isinstance(show_url, bool):
            raise ValueError('Closing scene show_url must be true or false')
        advert_visible = visible_segment(data, ad)
        if show_url and 'ymtuan.live' not in advert_visible:
            raise ValueError('Show the actual website address in the closing scene')
        if not show_url:
            closing_display = []
            left = len(chars(ad['narration']))
            authored = caption_texts(data)
            for spoken, shown in reversed(list(zip(authored, data.get('caption_display', authored)))):
                if left <= 0:
                    break
                closing_display.append(shown)
                left -= len(chars(spoken))
            if 'ymtuanlive' in chars(' '.join([advert_visible, ad['narration'], *closing_display])):
                raise ValueError('When show_url is false, omit the URL from the closing picture, narration and subtitles')
        for segment in [data['intro'], ad]:
            visible_segment(data, segment)
        if any(w in ad['narration'] for w in ('全网最低', '绝对稳定', '保证售后', '随时下单')):
            raise ValueError('Do not invent price, reliability, after-sales or shop-availability promises')
        order = [data['intro']['narration']] + [s['narration'] for s in stories] + [ad['narration']]
        if ''.join(order) != data['narration']:
            raise ValueError('Narration must exactly follow intro → offers/news → website advert')
    except (ValueError, KeyError, TypeError, AttributeError, OSError) as error:
        errors.append(str(error))
    warnings.append('Field and quote checks do not prove facts, semantic equivalence or human approval.')
    return {'ok': not errors, 'errors': errors, 'warnings': warnings, 'checked_at': now.isoformat(), 'status': 'pending_review'}
