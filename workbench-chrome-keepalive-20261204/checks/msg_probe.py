import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js',encoding='utf-8').read()
# find the growth message branch to mirror validation pattern
i=t.find('chrome.runtime.onMessage.addListener')
print(t[i:i+1200])
