p='checks/preview-media-harness.cjs'
s=open(p,encoding='utf-8').read()
old='<div data-testid="SideNav_AccountSwitcher_Button">羊毛团 @ymtuanlive</div>'
new='<div data-testid="SideNav_AccountSwitcher_Button">羊毛团 @ymtuanlive</div>\n    <a data-testid="AppTabBar_Profile_Link" href="https://x.com/ymtuanlive">p</a>'
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('anchor added')
