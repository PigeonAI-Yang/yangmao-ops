"""Sample the signed-in X video analytics UI from the existing publisher Edge session."""
import json
import re
import time
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, urlsplit

import requests
import websocket

ROOT = Path(__file__).resolve().parents[2]
CDP = "http://127.0.0.1:9334"
OVERVIEW = "https://x.com/i/account_analytics/video"
TZ = timezone(timedelta(hours=8))
JS = """(() => {
 const main=document.querySelector('main');
 const text=main?.innerText || '';
 const links=[...new Set([...document.querySelectorAll('main a[href*="/account_analytics/video/"]')].map(a=>a.href))];
 return {url:location.href,account:document.querySelector('[data-testid=AppTabBar_Profile_Link]')?.getAttribute('href'),
 text,dialog:document.querySelector('[role=dialog]')?.innerText,
 window:[...document.querySelectorAll('main button.bg-btn-primary')].map(b=>b.innerText)[0],
 listings:[...document.querySelectorAll('main a[href*="/account_analytics/video/"]')].filter(a=>a.innerText.includes('views')).map(a=>({url:a.href,label:a.innerText})),
 denied:/\/login|\/account\/access/.test(location.pathname)||/access denied|rate limit exceeded|verify you are human|验证你是真人/i.test(document.body?.innerText||'')};
})()"""


def read(url, ready):
    post_detail = re.fullmatch(r'https://x\.com/ymtuanlive/status/\d+/analytics', url)
    if urlsplit(url).netloc != 'x.com' or not (url.startswith(OVERVIEW) or post_detail):
        raise ValueError("Unexpected analytics link")
    target = requests.put(CDP + '/json/new?' + quote(url, safe=":/"), timeout=8).json()
    try:
        with closing(websocket.create_connection(target['webSocketDebuggerUrl'], suppress_origin=True, timeout=8)) as ws:
            for i in range(24):
                ws.send(json.dumps({'id': i+1, 'method':'Runtime.evaluate',
                                    'params':{'expression':JS, 'returnByValue':True}}))
                while True:
                    result=json.loads(ws.recv())
                    if result.get('id')==i+1:
                        break
                data=result['result']['result'].get('value', {})
                if data.get('denied') or data.get('account') not in (None,'/ymtuanlive'):
                    raise PermissionError("Login, access restriction or different account")
                if data.get('account')=='/ymtuanlive' and (data.get('window') or post_detail) and ready(data) and (not post_detail or i>=8):
                    return data
                time.sleep(.6)
            raise RuntimeError("Incomplete analytics page: "+url)
    finally:
        requests.get(CDP+'/json/close/'+target['id'],timeout=5)


def metric(text, label):
    match = re.search(r'(?:^|\n)'+re.escape(label)+r'\n([\d,.]+(?::\d+)?%?)(?=\n|$)',text)
    return match[1] if match else None


def pairs(text):
    items = [x.strip() for x in text.splitlines() if x.strip()]
    return [{'name':(items[i-1] if i and '%' not in items[i-1] else '未标地区'),'value':item}
            for i,item in enumerate(items) if re.fullmatch(r'[\d.]+%',item)]


def sample():
    start=datetime.now(TZ)
    overview=read(OVERVIEW,lambda d: bool(d['listings']) and 'Video Completion' in d['text'])
    labels=['Views','Watch Time (hours)','Completion Rate','Average Watch Time']
    receipt={'observed':start.isoformat(timespec='seconds'),'account':'@ymtuanlive','url':OVERVIEW,
             'window':overview['window'],'summary':{k:metric(overview['text'],k) for k in labels},
             'library':overview['listings'],'videos':[]}
    for row in overview['listings']:
        uploaded=re.search(r'\d{4}/\d{1,2}/\d{1,2}',row['label'])
        if not uploaded or datetime.strptime(uploaded[0],'%Y/%m/%d').date()<start.date()-timedelta(days=7):
            continue
        try:
            d=read(row['url'],lambda r: 'Posts (' in r['text'] and 'Average Watch Time' in r['text'])
        except RuntimeError as error:
            receipt.setdefault('unavailable', []).append(str(error))
            continue
        report=d['text']
        header=report.split('All time')[0]
        posts=re.search(r'@ymtuanlive\n[^\n]+\n([^\n]+)',report)
        location,_,device=report.partition('\nDevice\n')
        receipt['videos'].append({'url':row['url'],'uploaded':uploaded[0],'length':row['label'].split('Untitled')[0].strip(),
            'title':posts[1] if posts else '未关联原帖','window':d['window'],
            'metrics':{k:metric(report if k=='Watch Time (hours)' else header,k) for k in labels},
            'countries':pairs(location.partition('\nCountry\n')[2]),'devices':pairs(device),
            'observed':datetime.now(TZ).isoformat(timespec='seconds')})
    folder=ROOT/'docs/operations/runs'/str(start.date())
    folder.mkdir(parents=True, exist_ok=True)
    latest_posts = sorted((folder.parent).glob('*/x-post-views.json'))
    receipt['postAnalytics'] = []
    if latest_posts:
        for post in json.loads(latest_posts[-1].read_text(encoding='utf-8-sig')):
            try:
                detail = read(post['url']+'/analytics', lambda d: '展示量' in (d.get('dialog') or '') and '视频' in d['dialog'])
            except RuntimeError as error:
                receipt.setdefault('unavailable', []).append(str(error))
                continue
            metrics = {label:metric(detail['dialog'], label) for label in
                       ('展示量','参与','详情展开','个人资料访问量','链接点击量','独立浏览量','浏览量')}
            if (metrics['展示量'] == '0' and (post.get('postViews') or 0) > 0):
                receipt.setdefault('unavailable', []).append('Post analytics still loading: '+post['url'])
                continue
            receipt['postAnalytics'].append({'post':post['post'], 'url':post['url'],
                'observed':datetime.now(TZ).isoformat(timespec='seconds'), 'metrics':metrics})
    out=folder/'x-video-analytics.json'
    if out.exists():
        prior=json.loads(out.read_text(encoding='utf-8'))
        for key in ('videos','postAnalytics'):
            fresh={r['url'] for r in receipt[key]}
            receipt[key].extend(r for r in prior.get(key,[]) if r['url'] not in fresh)
    tmp=out.with_suffix('.tmp')
    tmp.write_text(json.dumps(receipt,ensure_ascii=False,indent=2),encoding='utf8')
    tmp.replace(out)
    print(receipt['window'],receipt['summary'])
    for v in receipt['videos']:
        print(v['uploaded'],v['length'],v['title'][:38],v['metrics'])


if __name__=='__main__':
    sample()
