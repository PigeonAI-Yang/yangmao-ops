src=open(r"J:\PigeonYang\yangmao-ops\target\article-resume-20261201\extension\articles.js",encoding="utf-8").read()
for probe in ["const clean =","const dialogs","readyState","controls_missing","editor_controls_unconfirmed","async function layout(","article_layout_previous_effect_unknown"]:
    print(probe,"->",src.find(probe))
i=src.find("const clean =")
print(repr(src[i:i+330]))
