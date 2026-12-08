"""Check the actual static files against the isolated Rust server at the reference viewport."""
from io import BytesIO
from pathlib import Path
import tempfile
from PIL import Image,ImageDraw
from playwright.sync_api import sync_playwright,expect
from workbench_next_writer import isolated_api

def main():
    with isolated_api() as (origin,_),sync_playwright() as pw:
        b=pw.chromium.launch(channel="msedge")
        p=b.new_page(viewport={"width":1130,"height":842})
        p.set_default_timeout(8000);bad=[]
        p.on("pageerror",lambda e:bad.append(str(e)))
        p.add_init_script("document.addEventListener('securitypolicyviolation',e=>(window.badCSP ||= []).push(e.effectiveDirective+':'+e.blockedURI))")
        crops=[];folder=Path(tempfile.gettempdir())
        for theme in ("light","dark"):
            p.goto(origin);p.evaluate("(v)=>localStorage.setItem('workbench-theme',v)",theme)
            atlas=Image.new("RGB",(1131,1192),"#777");draw=ImageDraw.Draw(atlas)
            for i,route in enumerate("today write work calendar inbox social insights timeline task-admin ledger settings".split()):
                p.goto(origin+"/?date=2026-12-02&view="+route);p.wait_for_selector("main .view")
                p.wait_for_timeout(300)
                assert p.locator("html").get_attribute("data-theme")==theme
                if route=="social":
                    p.get_by_role("button",name="平台数据").click();p.get_by_role("button",name="30 天").click()
                    expect(p.get_by_role("heading",name="X 创作者数据")).to_be_visible();p.keyboard.press("Escape")
                if route=="task-admin":
                    p.goto(origin+"/?date=2026-12-02&view=task-admin#ta-task-morning_w1")
                    expect(p.locator("dialog[open]")).to_contain_text("W1 官网晨采");p.keyboard.press("Escape")
                if route=="today":
                    for nav,top in ((166,34),(205,48)):
                        p.evaluate("([n,t])=>{document.documentElement.style.setProperty('--nav',n+'px');document.documentElement.style.setProperty('--top',t+'px')}",[nav,top])
                        bb=p.locator("main").bounding_box()
                        assert abs(bb["x"]-(nav-1))<1 and abs(bb["y"]-(top-1))<1,bb
                        crops.append(Image.open(BytesIO(p.screenshot(clip=dict(x=nav-5,y=top-5,width=40,height=40)))).convert("RGB"))
                    p.evaluate("['--nav','--top'].forEach(k=>document.documentElement.style.removeProperty(k))")
                bad.extend(p.evaluate("window.badCSP||[]"))
                tile=Image.open(BytesIO(p.screenshot())).resize((377,281));x=i%3*377;y=i//3*298;atlas.paste(tile,(x,y));draw.text((x+8,y+281),route,fill="white")
            atlas.save(folder/("yangmao-next-11-"+theme+".png"));print(theme,"11 static routes",flush=True)
        print("JS/CSP issues",bad[:10]);assert not bad
        img=Image.new("RGB",(480,120))
        for i,c in enumerate(crops):img.paste(c.resize((120,120),Image.Resampling.NEAREST),(i*120,0))
        img.save(folder/"yangmao-next-junction-3x.png");b.close()
if __name__=="__main__":main()

