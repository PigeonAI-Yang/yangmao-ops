import io,re
base=r'J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\pre-multimedia'
probes=['MediaShape','media_shape','frozen_short_package','current_short_fingerprint','ordered_positions','ordered_media','upgrade_required','short_package_v2','x_short_media_v2','images[','positional','stable_media_ids','capabilit']
for name in ('extension_jobs.rs','manual_x.rs'):
    text=io.open(base+'\\\\'+name,encoding='utf-8').read()
    hits=[p for p in probes if p in text]
    print(name,'probe hits:',hits if hits else 'NONE','| braces:',text.count('{')-text.count('}'),'| parens rough ok')
# also confirm no leftover inversion markers or duplicated fragments
text=io.open(base+r'\extension_jobs.rs',encoding='utf-8').read()
print('status_url def count:',text.count('fn status_url'))
print('double status_url fragment:', len(re.findall(r'status_url\(.*status_url\(',text)))
