"""Offline B站 creator-list and same-origin analysis replay. All requests are fulfilled locally."""

import json

from operations import EDGE, ROOT, sync_playwright

ORIGIN = "https://member.bilibili.com"
LIST = ORIGIN + "/platform/upload-manager/article"
ID = "BV1fEUXzDEJ4"
OTHER = "BV1wwUxzmEaW"
TITLE = "Claude Opus 5.6 发布价格没涨，假期还送双倍额度：12 月 23 日 AI 羊毛日报"
OTHER_TITLE = "每天白嫖 200 万 token！ChatGPT 额度开始回滚，OpenTV 6 天冲上 1,600 星"
DATA = f"{LIST}/data/{ID}"
FRAME = f"{ORIGIN}/york/data-center-web/dataCenter/archive/play?tmid=&bvid={ID}&tab="
HEADER = "<nav><a>已发布 22</a><a>进行中 0</a><a>未通过 0</a></nav>"
EXT = ROOT / "browser-extension"


def row(bv, title):
    url = f"https://www.bilibili.com/video/{bv}"
    return f"""<section>
      <div><a href="{url}">09:19</a></div>
      <div><a href="{url}/">{title}</a><p>2026年12月23日 22:13:10</p></div>
      <div><a href="{LIST}/data/{bv}">&#xe69a; 数据</a></div>
      <div><span>126</span><span>0</span></div>
    </section>"""


def show(page, url, body):
    page.goto(url)
    page.evaluate("(html)=>document.body.innerHTML=html", body)
    page.add_script_tag(path=str(EXT / "bilibili-chrome-view.js"))


def run(page, url=LIST, **extra):
    args = dict(url=url, uid="999999", background=True, titles=[TITLE], bvid="",
                surface="work_list" if url == LIST else "analysis")
    return json.loads(page.evaluate("args=>BiliChromeView(args)", {**args, **extra}))


def surfaces(page, documents):
    older = row(OTHER, OTHER_TITLE).replace("23日 22:13:10", "20日 22:49:21").replace("09:19", "06:52")
    good = HEADER + row(ID, TITLE) + older
    show(page, LIST, good)
    observed = run(page)
    print("creator-list", observed)
    assert observed["status"] == "metric_unconfirmed"
    assert observed["discovered_title"] == TITLE and observed["bvid"] == ID
    assert observed["published_row"] and observed["analysis_entry"] == {"status": "identified", "url": DATA}
    assert run(page, bvid=ID)["analysis_entry"]["url"] == DATA
    other = run(page, titles=[OTHER_TITLE], episode="2026-12-20", planned_at="2026-12-21T08:00:00+08:00")
    assert other["bvid"] == OTHER and other["published_row"]
    assert run(page, episode="2026-12-23", planned_at="2026-12-23T21:30:00+08:00")["status"] == "work_unconfirmed"
    for body in [
        HEADER + row(ID, TITLE) + row(OTHER, TITLE),
        HEADER + row(ID, TITLE) * 2,
        good.replace("进行中 0", "进行中 1"),
        good.replace("22:13:10", "22:13:10 定时发布"),
        good.replace(DATA, DATA.replace(ID, OTHER)),
        good.replace(TITLE, TITLE + " 新版"),
        HEADER + row(ID, TITLE).replace("2026年12月23日 22:13:10", "已退回"),
    ]:
        page.evaluate("(html)=>document.body.innerHTML=html", body)
        assert run(page)["status"] == "work_unconfirmed", body
    legacy = (f'<div class="video-item"><a href="https://www.bilibili.com/video/{ID}">{TITLE}</a>'
              '<span>已发布</span><span>播放量</span><b>0</b></div>')
    page.evaluate("(html)=>document.body.innerHTML=html", legacy)
    assert run(page)["value"] == "0"
    frame = f"<h1>{TITLE}</h1><div>888</div><div><span>总播放：</span><strong>126</strong></div>"
    documents[FRAME] = frame
    show(page, DATA, f'<iframe title="数据中心" src="{FRAME}"></iframe>')
    embedded = page.frame_locator("iframe")
    embedded.locator("strong").wait_for()
    raw = run(page, DATA, bvid=ID)
    print("analysis", raw)
    assert raw["status"] == "observed" and raw["metrics"] == [dict(label="播放量", value="126", unit=None, raw="126")]
    assert raw["title"] == TITLE and raw["display_label"] == "总播放"
    for body, status in [
        (frame.replace(TITLE, "其他作品"), "analysis_work_unconfirmed"),
        (frame.replace("126", "1.3万"), "analysis_metrics_unconfirmed"),
        (frame.replace("总播放：", "游客占比："), "analysis_metrics_unconfirmed"),
        (frame + "<div>总播放：155</div>", "analysis_metrics_unconfirmed"),
        (frame + '<div role="alert">登录后查看</div>', "login_required"),
        (frame + '<div role="alert">安全验证</div>', "verification_required"),
        (frame + '<div role="dialog"><p>访问过于频繁，请稍后重试</p><button>确定</button></div>', "rate_limit"),
        (frame + '<div role="alert">无权访问该页面</div>', "forbidden"),
    ]:
        embedded.locator("body").evaluate("(el,body)=>el.innerHTML=body", body)
        assert run(page, DATA, bvid=ID)["status"] == status, status
    embedded.locator("body").evaluate("(el,body)=>el.innerHTML=body", frame)
    embedded.locator("body").evaluate("(el,url)=>el.ownerDocument.defaultView.history.replaceState(null,'',url)",
                                     FRAME.replace(ID, OTHER))
    assert run(page, DATA, bvid=ID)["status"] == "analysis_work_unconfirmed"
    url, src = DATA.replace(ID, OTHER), FRAME.replace(ID, OTHER)
    documents[url] = "<body></body>"
    documents[src] = frame.replace(TITLE, OTHER_TITLE).replace("126", "155")
    show(page, url, f'<iframe title="数据中心" src="{src}"></iframe>')
    page.frame_locator("iframe").locator("strong").wait_for()
    raw = run(page, url, bvid=OTHER, titles=[OTHER_TITLE])
    assert raw["title"] == OTHER_TITLE and raw["metrics"][0]["value"] == "155"
    page.evaluate("(src)=>document.querySelector('iframe').src=src", FRAME)
    page.frame_locator("iframe").locator("h1").get_by_text(TITLE).wait_for()
    assert run(page, url, bvid=OTHER, titles=[OTHER_TITLE])["status"] == "analysis_work_unconfirmed"
    return good


DRIVER = """async ({list, data, id, title, stop, changed})=>{
 const now = new Date(), today = new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai"}).format(now);
 const packet={task_run:11,purpose:"bilibili_creator_capture",slot:"scheduled-bili-evening",lease:"fixture",
   business_day:today,planned_at:now.toISOString(),deadline:new Date(+now+60000).toISOString(),
   target:{episode:"2026-12-23",work_id:"",titles:[title],account:"999999"}};
 const visited=[],reads={},actions=[];
 const report=await YangmaoBiliChrome.capture(packet,{
  reserve:async()=>1, guard:async()=>({allowed:true}),
  current:async(tab,url,doc)=>({url:location.href,document_id:changed&&reads[url]?"other":doc}),
  navigate:async(tab,url)=>{
   visited.push(url);history.replaceState(null,"",url);document.body.innerHTML="";
   return {url,document_id:"doc"+visited.length};
  },
  bindDiscovered:work=>{if(work!==id)throw Error("wrong target")},
  evaluate:async(tab,doc,func,args)=>{
   actions.push(args.action||args.surface);
   if(args.action)throw Error("unexpected action");
   const n=reads[args.url]=(reads[args.url]||0)+1;
   if(stop)document.body.innerHTML='<div role="alert">请先登录</div>';
   else if(n===2)document.body.innerHTML=args.surface==="work_list"?list:data;
   return {document_id:doc,value:await func(args)};
  },
  publicAllowed:async()=>false,
 });
 return {report,visited,reads,actions};
}"""


def capture(page, good):
    page.add_script_tag(path=str(EXT / "bilibili-chrome.js"))
    args = dict(list=good, data=f'<iframe src="{FRAME}"></iframe>', id=ID, title=TITLE)
    result = page.evaluate(DRIVER, args)
    assert result["visited"] == [LIST, DATA], result
    assert result["report"]["analysis"]["metrics"][0]["value"] == "126", result
    assert result["report"]["analysis"]["display_label"] == "总播放", result
    assert set(result["actions"]) == {"work_list", "analysis"}
    for case, status in [("stop", "login_required"), ("changed", "backend_route_unconfirmed")]:
        result = page.evaluate(DRIVER, {**args, case: True})
        assert result["visited"] == [LIST] and result["reads"][LIST] == 1, result
        assert result["report"]["status"] == status, result


def main():
    source = (ROOT / "src/bilibili_metrics_view.js").read_text(encoding="utf8").strip()
    view = (EXT / "bilibili-chrome-view.js").read_text(encoding="utf8")
    assert view.partition("\n")[2].strip() == "const BiliChromeView = " + source + ";"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=EDGE, headless=True, args=["--disable-background-networking"])
        try:
            documents = {LIST: "<body></body>", DATA: "<body></body>"}
            ctx = browser.new_context(service_workers="block")
            ctx.route("**/*", lambda r: r.fulfill(content_type="text/html; charset=utf-8", body=documents[r.request.url])
                      if r.request.url in documents else r.abort())
            page = ctx.new_page()
            page.set_default_timeout(4000)
            good = surfaces(page, documents)
            capture(page, good)
        finally:
            browser.close()
    print("B站列表识别、数据中心、延迟渲染、拒绝和换页中止通过")


if __name__ == "__main__":
    main()
