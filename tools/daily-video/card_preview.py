"""Silent fixture using the same planner, card validator and HTML renderer as daily build."""
import html
import json
import os
import re
from common import VIDEO, chars, read, write
from picture import build_template

PREVIEW = VIDEO / 'previews/info-cards'

REVIEW_SEEK_SCRIPT = '''window.seekCard=function(t){
window.__timelines[meta.id].seek(t);
const tick=Math.round(Number(t)*1000000);
const c=meta.captions.find(c=>Math.round(c.start*1000000)<=tick&&tick<Math.round(c.end*1000000));
document.getElementById("subtitle").textContent=c?c.text:"";
};window.seekCard(0);'''


def fixture_timing(data):
    text = chars(data['narration'])
    starts = [round(i * .14, 4) for i in range(len(text))]
    captions, offset = [], 0
    for caption in data['captions']:
        end = offset + len(chars(caption))
        captions.append({'start': starts[offset], 'duration': round((end - offset) * .14, 4)})
        offset = end
    if offset != len(text):
        raise ValueError('Fixture captions must cover the supplied narration')
    return {'origin': 'silent_template_fixture', 'characters': text, 'character_starts': starts,
            'duration': round(len(text) * .14, 4), 'captions': captions}


def scene_captions(scene, timing, display):
    captions = []
    for stamp, text in zip(timing['captions'], display):
        end = stamp['start'] + stamp['duration']
        if stamp['start'] < scene['start'] + scene['duration'] and end > scene['start']:
            captions.append({'start': stamp['start'] - scene['start'], 'end': end - scene['start'], 'text': text})
    return captions


def review_page(root, scenes, timing, data, target=None, title='信息卡正式模板 无声检查'):
    """Standalone inspection of production-generated scenes, without a browser operator."""
    target = target or PREVIEW
    if target.resolve().is_relative_to(root.resolve()):
        raise ValueError('The standalone review page must live outside the production project')
    target.mkdir(parents=True, exist_ok=True)
    asset_base = html.escape(os.path.relpath(root, target).replace(os.sep, '/') + '/', quote=True)
    blocks = []
    for scene in scenes:
        if 'card' not in scene['screen'] and 'adaptive' not in scene['screen']:
            continue
        sid = scene['id']
        fragment = (root / f'compositions/{sid}.html').read_text(encoding='utf-8')
        fragment = re.sub(r'^<template>|</template>$', '', fragment)
        captions = scene_captions(scene, timing, data['caption_display'])
        meta = json.dumps({'id': sid, 'captions': captions}, ensure_ascii=False).replace('<', '\\u003c')
        child = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><script src="assets/gsap.min.js"></script><body style="margin:0">' + fragment + '<div class="caption"><span id="subtitle"></span></div><script>const meta=' + meta + ';' + REVIEW_SEEK_SCRIPT + '</script></body></html>'
        buttons = ''.join(f'<button type="button" data-time="{beat["start"]}">{html.escape(beat["id"])}</button>' for beat in scene.get('card_beats',scene.get('adaptive_beats',[])))
        blocks.append(f'<section><h2>{html.escape(scene["screen"]["title"])}</h2><div class="viewport"><iframe title="{html.escape(sid)}" srcdoc="{html.escape(child, quote=True)}"></iframe></div><div class="controls"><button type="button" data-action="play" disabled aria-pressed="false">▶ 播放</button><button type="button" data-action="restart" disabled>↺ 从头播放</button>{buttons}<input aria-label="预览进度" type="range" min="0" max="{scene["duration"] - .001}" step="0.001" value="0"><output>0</output></div></section>')
    page = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><base href="' + asset_base + '"><title>' + html.escape(title) + '''</title><style>
body{margin:24px;background:#eee8de;font:16px/1.5 sans-serif;color:#141412}section{max-width:1280px;margin:30px auto}.viewport{position:relative;aspect-ratio:16/9;overflow:hidden}iframe{position:absolute;width:1920px;height:1080px;border:0;transform-origin:0 0}.controls{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:8px}input{flex:1;min-width:140px}button{padding:8px;background:#ffd43b;border:1px solid #222;cursor:pointer}button:disabled{opacity:.5;cursor:wait}output{font-variant-numeric:tabular-nums}h1,p{max-width:1280px;margin:12px auto}
</style><h1>''' + html.escape(title) + '''</h1><p>点击播放查看动画（无声），可暂停、拖动进度或从头播放。示例时点不代表实际配音。</p>''' + ''.join(blocks) + '''<script>
let activePause=null;
document.querySelectorAll('section').forEach(s=>{
  const f=s.querySelector('iframe'),r=s.querySelector('input'),o=s.querySelector('output');
  const play=s.querySelector('[data-action="play"]'),restart=s.querySelector('[data-action="restart"]');
  const end=Number(r.max);let frame=0,playing=false,origin=0;
  new ResizeObserver(()=>{f.style.transform='scale('+s.querySelector('.viewport').clientWidth/1920+')'}).observe(s);
  function seek(t){
    t=Math.max(0,Math.min(end,Number(t)));r.value=t;
    o.textContent=t.toFixed(2)+' / '+end.toFixed(2)+' s';
    if(typeof f.contentWindow.seekCard==='function')f.contentWindow.seekCard(t);
    if(!playing)play.textContent=t>=end?'↺ 重播':'▶ 播放';
  }
  function pause(){
    playing=false;cancelAnimationFrame(frame);play.setAttribute('aria-pressed','false');
    if(activePause===pause)activePause=null;
    seek(r.value);
  }
  function tick(now){
    if(!playing)return;
    seek((now-origin)/1000);
    if(Number(r.value)>=end){pause();return;}
    frame=requestAnimationFrame(tick);
  }
  function start(fromBeginning=false){
    if(activePause)activePause();
    if(fromBeginning||Number(r.value)>=end)seek(0);
    playing=true;activePause=pause;origin=performance.now()-Number(r.value)*1000;
    play.textContent='⏸ 暂停';play.setAttribute('aria-pressed','true');
    frame=requestAnimationFrame(tick);
  }
  play.onclick=()=>playing?pause():start();restart.onclick=()=>start(true);
  r.addEventListener('input',()=>{pause();seek(r.value)});
  s.querySelectorAll('[data-time]').forEach(b=>b.onclick=()=>{pause();seek(b.dataset.time)});
  function ready(){if(typeof f.contentWindow.seekCard==='function'){pause();play.disabled=false;restart.disabled=false;}}
  f.addEventListener('load',ready);ready();
});
document.addEventListener('visibilitychange',()=>{if(document.hidden&&activePause)activePause()});
</script></html>'''
    path = target / 'review.html'
    path.write_text(page, encoding='utf-8')
    legacy = root / 'review.html'
    if legacy.is_file():
        old = legacy.read_text(encoding='utf-8')
        if '<title>信息卡正式模板 无声检查</title>' not in old or '<h1>正式信息卡模板 无声检查</h1>' not in old:
            raise ValueError('Preserve the unknown root review.html; move it outside the project before checking')
        legacy.unlink()
    return path


def template_preview():
    root = VIDEO / 'templates/info-cards'
    data = read(root / 'content.json')
    if data.get('fixture') is not True or data.get('status') != 'pending_review':
        raise ValueError('Information-card examples must stay pending_review fixtures')
    timing = fixture_timing(data)
    scenes = build_template(root, data, timing)
    write(root / 'fixture-timings.json', timing)
    review_page(root, scenes, timing, data, title='羊毛团信息卡 可读性修订 V07至V08')
    return root
