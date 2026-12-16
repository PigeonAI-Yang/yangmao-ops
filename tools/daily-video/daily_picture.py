"""Fixed editorial layouts. Episode data supplies only text selections and framing."""
from html import escape
from PIL import Image


def scene(s, asset):
    sid, duration = s["id"], s["duration"]
    js = f'const tl=window.__timelines["{sid}"]=gsap.timeline({{paused:true}});'
    if asset:
        with Image.open(s["media"]) as im:
            iw, ih = im.size
        x, y, zoom = s["crop"]
        width = 1736 / zoom
        height = width * ih / iw

        def offset(size, box, center):
            if size <= box:
                return (box-size)/2
            return min(0, max(box-size, box/2-center*size))

        art = (f'<img id="{sid}-img" src="{asset}" style="position:absolute;width:{width}px;'
               f'height:{height}px;left:{offset(width,1736,x)}px;top:{offset(height,784,y)}px">')
        js += f'tl.to("#{sid}-img",{{scale:1.024,duration:{duration},ease:"sine.inOut"}});'
    elif s.get("section"):
        art = ('<div style="background:#ffd251;color:#142424;display:flex;align-items:center;'
               'justify-content:center;gap:60px;height:100%;font-size:104px;font-weight:900">'
               f'<span style="font-size:145px">{s["items"]:02}</span> / {escape(s["section"])}</div>')
    else:
        # The highlighted phrase and its context come from the same signed row.
        color = ["#94c9ff", "#84dcca", "#ffd24b", "#95e2bd", "#ffc28e"][s["para"] % 5]
        left, right = s["span"]
        text = s["fields"]["detail"]
        body = (escape(text[:left]) + f'<b style="color:{color}">' +
                escape(text[left:right]) + '</b>' + escape(text[right:]))
        focus = escape(s["focus"])
        size = 43 if len(text) > 100 else 48
        art = (f'<div style="height:100%;background:#172526;color:white">'
               f'<aside style="position:absolute;inset:0 auto 0 0;width:808px;background:#fff9ee;'
               f'color:#172526;padding:55px;box-sizing:border-box;font-size:50px;font-weight:900">'
               f'{escape(s["captions_key"])}<div id="{sid}-topic" style="margin-top:100px;font-size:82px;'
               f'line-height:1.23;overflow-wrap:anywhere">{focus}</div>'
               f'<div id="{sid}-progress" style="margin-top:32px;height:18px;background:{color};'
               f'width:{100*(s["step"]+1)/s["count"]}%"></div></aside>'
               f'<section style="position:absolute;left:855px;top:24px;width:830px">'
               f'<div style="font-size:53px;color:{color};font-weight:900">{focus}</div>'
               f'<article style="margin-top:18px;padding-top:20px;border-top:4px solid {color};'
               f'font-size:{size}px;font-weight:660;line-height:1.24;overflow-wrap:anywhere">{body}</article>'
               '</section></div>')
        js += (f'tl.from("#{sid}-topic",{{y:22,duration:.4,ease:"power2.out"}},0);'
               f'tl.from("#{sid}-progress",{{scaleX:0,transformOrigin:"left center",duration:.7}},0);')
    return (f'<template><div id="{sid}" data-composition-id="{sid}" data-start="0" '
            f'data-duration="{duration}" data-width="1920" data-height="1080">'
            '<div style="position:absolute;top:142px;left:92px;width:1736px;height:784px;'
            'overflow:hidden;font-family:Daily,Microsoft YaHei,sans-serif;background:#faf7ef">'
            f'{art}</div></div><script>(()=>{{{js}}})();</script></template>')
