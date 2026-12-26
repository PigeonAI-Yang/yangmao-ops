"""Explicit silent fixtures for the measured production layout renderer."""
from common import VIDEO, read, write
from adaptive import TEMPLATE, layout_plan, LayoutError
from picture import build_template
from card_preview import fixture_timing, review_page

PREVIEW=VIDEO/'previews/adaptive'


def template_preview():
    data=read(TEMPLATE/'content.json')
    if data.get('fixture') is not True or data.get('status')!='pending_review':
        raise ValueError('Adaptive templates must be pending_review silent fixtures')
    timing=fixture_timing(data)
    scenes=build_template(TEMPLATE,data,timing)
    write(TEMPLATE/'fixture-timings.json',timing)
    review_page(TEMPLATE,scenes,timing,data,target=PREVIEW,title='羊毛团自适应模板 视觉修订 V01至V10')
    negative=[]
    for case in read(TEMPLATE/'negative-cases.json'):
        try:
            result=layout_plan(case['screen'],TEMPLATE)
        except LayoutError as error:
            result=error.report
        negative.append({'id':case['id'],'expected':case['expected'],'result':result})
    write(TEMPLATE/'capacity-cases.json',{'status':'pending_review','cases':negative})
    return TEMPLATE
