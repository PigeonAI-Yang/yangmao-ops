/* 羊毛团每日运营复盘 —— React 18 UMD，离线 file://，无 JSX（React.createElement） */
/* global React, ReactDOM */
(function(){
"use strict";
var h = React.createElement;
var useState = React.useState, useMemo = React.useMemo, useEffect = React.useEffect, useRef = React.useRef;
var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- 数据 ---------- */
var raw = document.getElementById('review-data').textContent;
var ROOT = null;
var DATA = [];
try { ROOT = JSON.parse(raw); DATA = Array.isArray(ROOT) ? ROOT : (ROOT && ROOT.items) || []; } catch(e){ DATA = []; }
DATA = DATA.filter(function(d){return d && d.date;}).sort(function(a,b){return a.date<b.date?-1:a.date>b.date?1:0;});
var CHANNELS = (ROOT && ROOT.channels) || [];

var METRICS = [
	{k:'visits', zh:'非后台访问', src:'Cloudflare · 所有访问渠道', scope:'当日全站访问，已扣除后台', kind:'visit'},
	{k:'zhBlog', zh:'中文博客访问', src:'Cloudflare · 所有访问渠道', scope:'当日成功访问中文博客文章页', kind:'visit'},
	{k:'enBlog', zh:'英文博客访问', src:'Cloudflare · 所有访问渠道', scope:'当日成功访问英文博客文章页', kind:'visit'},
	{k:'impressions', zh:'搜索展示', src:'Google Search Console', scope:'统计期内搜索结果中的展示次数', kind:'gsc'},
	{k:'clicks', zh:'搜索点击', src:'Google Search Console', scope:'统计期内从搜索结果点进本站的次数', kind:'gsc'}
];
var SECTIONS = [
	{k:'overview', zh:'总览'},
	{k:'traffic', zh:'流量与来源'},
	{k:'search', zh:'搜索表现'},
	{k:'content', zh:'内容与视频'},
	{k:'review', zh:'复盘与行动'}
];

function esc(s){return String(s==null?'':s);}
function num(v){return (typeof v==='number' && isFinite(v)) ? v : null;}
function fmt(v){return v==null ? '—' : v.toLocaleString('zh-CN');}
function pct(a,b){return (a!=null && b) ? Math.round(a/b*100) : null;}

/* ---------- 通用小组件 ---------- */
function Panel(props){
	return h('section',{className:'panel'+(props.cls?' '+props.cls:''),id:props.id},
		props.bare?props.children:[h('header',{className:'panel__title'},props.title,props.extra?h('span',{className:'panel__extra'},props.extra):null),h('div',{className:'panel__body'},props.children)]);
}
function Delta(props){
	var c=props.cur,p=props.prev;
	if(c==null||p==null) return null;
	var d=c-p; if(d===0) return h('span',{className:'metric__delta flat'},'±0');
	return h('span',{className:'metric__delta '+(d>0?'up':'down')},d>0?'▲ '+fmt(d):'▼ '+fmt(-d));
}


/* ---------- 趋势图 ---------- */
function TrendChart(props){
	var mt=props.metric, vs=props.days, onPick=props.onPick, cur=props.cur;
	var W=560,H=210,pl=44,pr=14,pt=18,pb=32;
	var pts=vs.map(function(d,i){var m=d.metrics||{};return {i:i,v:num(m[mt.k]),d:d.date};});
	var valid=pts.filter(function(p){return p.v!=null;});
	var svg=[];
	svg.push(h('defs',{key:'d'},
		h('linearGradient',{id:'agrad',x1:0,y1:0,x2:0,y2:1},
			h('stop',{offset:'0%','stopColor':'#ffd43b','stopOpacity':.9}),
			h('stop',{offset:'100%','stopColor':'#ffd43b','stopOpacity':.06}))));
	if(valid.length<1){
		svg.push(h('text',{key:'e',x:W/2,y:H/2,textAnchor:'middle',className:'chart__xlab',fontSize:13},'该指标暂无数据'));
	}else{
		var max=Math.max.apply(null,valid.map(function(p){return p.v;}))*1.12||1;
		var n=pts.length,span=Math.max(n-1,1);
		var X=function(i){return pl+(W-pl-pr)*(i/span);};
		var Y=function(v){return pt+(H-pt-pb)*(1-v/max);};
		for(var g=0;g<=4;g++){var gy=pt+(H-pt-pb)*g/4;
			svg.push(h('line',{key:'g'+g,className:'chart__grid',x1:pl,y1:gy,x2:W-pr,y2:gy}));
			svg.push(h('text',{key:'yt'+g,className:'chart__ylab',x:pl-9,y:gy+3.5,textAnchor:'end'},fmt(Math.round(max*(1-g/4)))));}
		var segs=[],seg=[];
		pts.forEach(function(p){ if(p.v==null){ if(seg.length>1)segs.push(seg); seg=[]; } else seg.push([X(p.i),Y(p.v)]); });
		if(seg.length>1)segs.push(seg);
		segs.forEach(function(s,si){
			var d='M'+s.map(function(q){return q[0].toFixed(1)+','+q[1].toFixed(1);}).join(' L');
			svg.push(h('path',{key:'a'+si,className:'chart__area',d:d+' L'+s[s.length-1][0].toFixed(1)+','+(H-pb)+' L'+s[0][0].toFixed(1)+','+(H-pb)+' Z'}));
			svg.push(h('path',{key:'l'+si,className:'chart__line',d:d}));
		});
		pts.forEach(function(p,pi){ if(p.v!=null){
			var iscur=cur&&p.d===cur.date;
			svg.push(h('circle',{key:'p'+pi,className:'chart__dot'+(iscur?' on':''),cx:X(p.i),cy:Y(p.v),r:iscur?5:4,
				onMouseEnter:function(e){var t=document.getElementById('tip');var r=e.target.getBoundingClientRect();
					t.textContent=p.d+' · '+mt.zh+' '+fmt(p.v);t.style.left=(r.left+r.width/2)+'px';t.style.top=(r.top-8)+'px';t.classList.add('show');},
				onMouseLeave:function(){document.getElementById('tip').classList.remove('show');},
				onClick:function(){onPick(p.d);}})); }});
		var seen={},lblIdx=[];
		[0,Math.floor(span/2),n-1].forEach(function(ii){ if(ii!=null&&!seen[ii]){seen[ii]=1;lblIdx.push(ii);} });
		lblIdx.forEach(function(ii){ if(pts[ii])
			svg.push(h('text',{key:'x'+ii,className:'chart__xlab',x:X(ii),y:H-9,textAnchor:'middle'},pts[ii].d.slice(5)));});
	}
	return h('div',null,
		h('svg',{className:'chart chart--big',viewBox:'0 0 '+W+' '+H,role:'img','aria-label':mt.zh+'趋势'},svg),
		h('p',{className:'chart__note'},
			h('span',null,h('span',{className:'lgdot',style:{background:'var(--accent-ink)'}}),mt.zh),
			h('span',null,mt.src),
			h('span',null,valid.length+' / '+pts.length+' 天有数据'),
			(mt.kind==='gsc'&&cur&&cur.gscWindow)?h('span',null,cur.gscWindow):null
		));
}

/* ---------- 占比条 ---------- */
function ShareBar(props){
	var total=props.items.reduce(function(s,x){return s+(x.v||0);},0);
	if(total<=0) return h('div',{className:'vempty'},'无数据');
	return h('div',{className:'share'},
		h('div',{className:'share__row'},
			props.items.map(function(x){var w=total?(x.v/total*100):0;
				return h('span',{key:x.k,className:'share__seg',style:{flex:'0 0 '+w+'%',background:x.color}},
					w>=12?(x.label+' '+Math.round(w)+'%'):'');})),
		h('div',{className:'share__leg'},
			props.items.map(function(x){return h('span',{key:x.k},
				h('span',{className:'lgdot',style:{background:x.color}}),x.label+' ',h('b',null,fmt(x.v)));})));
}

/* ---------- 大字号占比（类别+数量+比例直接读数，无图例） ---------- */
function BigShare(props){ /* items:[{k,label,v,color}] */
	var total=props.items.reduce(function(s,x){return s+(x.v||0);},0);
	if(total<=0) return h('div',{className:'vempty'},'无数据');
	return h('div',{className:'bshare'},
		props.items.map(function(x){
			var w=total?(x.v/total*100):0;
			return h('div',{key:x.k,className:'bshare__row'},
				h('span',{className:'bshare__lab'},x.label),
				h('span',{className:'bshare__track'},h('span',{className:'bshare__fill',style:{width:w+'%',background:x.color}})),
				h('span',{className:'bshare__val'},x.v==null?'—':fmt(x.v)),
				h('span',{className:'bshare__pct'},x.v==null?'—':w.toFixed(1)+'%'));
		}));
}

/* ---------- 明细条形 ---------- */
function BarRow(props){
	var w=(props.value!=null&&props.max>0)?Math.max(props.value/props.max*100,props.value>0?3:0):0;
	return h('div',{className:'barrow'},
		h('span',{className:'barrow__lab'},props.label),
		h('span',{className:'barrow__track'},h('span',{className:'barrow__fill',style:{width:w+'%'}})),
		h('span',{className:'barrow__val'+(props.value==null?' na':'')},props.value==null?'—':fmt(props.value)));
}

/* ---------- 进站渠道对照表 ---------- */
function ChannelChart(props){
	var snapshots=CHANNELS;
	var latest=snapshots[snapshots.length-1];
	var recent=latest && props.latestReview && latest.date>props.date;
	var st=useState(true);
	var chosen=recent && st[0] ? latest.date : props.date;
	var sample=snapshots.find(function(s){return s.date===chosen;});
	var labels={x:'X',bilibili:'B 站',google:'Google',zhihu:'知乎',v2ex:'V2EX',youtube:'YouTube',direct:'直接／无来源',other:'其他来源'};
	var counts=sample && sample.counts;
	var total=counts && Object.values(counts).reduce(function(a,b){return a+b;},0);
	var rows=Object.keys(labels).map(function(k){
		var value=counts&&counts[k],percent=(total&&value!=null)?value/total*100:0;
		return {k:k,label:labels[k],v:value,pct:percent};
	}).sort(function(a,b){return (b.v||0)-(a.v||0);});
	return h(Panel,{title:'进站渠道',extra:sample?(chosen+' · '+sample.from.slice(11,16)+' 采样'):null},
		recent?h('div',{className:'tabs'},[true,false].map(function(v){
			return h('button',{key:String(v),className:'tab'+(st[0]===v?' on':''),onClick:function(){st[1](v);}},v?'最新采样 '+latest.date:'复盘日 '+props.date);
		})):null,
		sample?h('div',null,
			h('div',{className:'tblwrap'},
				h('table',{className:'ctable'},
					h('thead',null,h('tr',null,
						h('th',{className:'ctable__name'},'渠道'),
						h('th',{className:'ctable__num'},'次数'),
						h('th',{className:'ctable__bar'},'占比'),
						h('th',{className:'ctable__pct'},'%'))),
					h('tbody',null,rows.map(function(r){
						return h('tr',{key:r.k},
							h('td',{className:'ctable__name'},r.label),
							h('td',{className:'ctable__num'},r.v==null?'—':fmt(r.v)),
							h('td',{className:'ctable__bar'},h('span',{className:'ctable__track'},h('span',{className:'ctable__fill',style:{width:r.pct+'%'}}))),
							h('td',{className:'ctable__pct'},r.v==null?'—':r.pct.toFixed(1)+'%'));
					})))),
			h('p',{className:'chart__note'},
				'共 ',h('b',null,fmt(total)),' 次进站 · '+chosen+' '+sample.from.slice(11,16)+' 至 '+(sample.until.slice(0,10)>chosen?'24:00':sample.until.slice(11,16))+'（北京时间）',
				sample.splitFrom?' · 知乎／V2EX／YouTube 自 '+sample.splitFrom.slice(11,16)+' 起单列，此前计入其他来源。':null,
				' · 按进站链接渠道标记或浏览器来源计数；直接／无来源含 App 隐去来源的访问。'))
			:h('p',{className:'vempty'},chosen?chosen+' 没有可用的渠道明细':'请选择复盘日期'));
}

/* ---------- 复盘正文卡 ---------- */
function RevCard(props){
	var d=props.day;
	if(!d) return h('article',{className:'rev'},
		h('div',{className:'empty'},h('img',{src:'../../../public/assets/miejiang/q-04-thinking.png',alt:''}),
			h('p',null,'该区间/关键词下暂无复盘')));
	return h('article',{className:'rev'+(reduced?'':' rise'),key:d.date},
		h('div',{className:'rev__body',dangerouslySetInnerHTML:{__html:d.html||'<p>本日无复盘正文。</p>'}}),
		h('footer',{className:'rev__src'},
			d.source?h('span',null,'回执 ',h('a',{href:d.source},d.source.split('/').pop())):null,
			(d.sources||[]).map(function(s,i){return h('a',{key:i,href:s.href},s.label||s.href);})));
}

/* ---------- 分区区块 ---------- */
function PostViews(props){
	var samples=ROOT.xViews||{};
	var dates=Object.keys(samples).sort();
	var date=props.latest?dates[dates.length-1]:props.date;
	var rows=samples[date];
	if(!rows||!rows.length)return null;
	return h('div',null,
		h('p',{className:'plist__note'},'X 帖子累计查看次数 · '+date+' 采样（北京时间）'),
		h('div',{className:'plist'},
			rows.map(function(v,i){return h('a',{key:v.url||i,className:'pitem',href:v.url,title:v.post},
				h('span',{className:'pitem__post'},v.post||'—'),
				h('span',{className:'pitem__num'},
					h('b',{className:'pitem__views'},v.postViews!=null?fmt(v.postViews):'—'),
					h('span',{className:'pitem__lab'},'次')),
				h('span',{className:'pitem__obs'},(v.observed||'').slice(11,16)));})));
}

function VideoAnalytics(props){
	var reports=ROOT.videoReports||{};
	var dates=Object.keys(reports).sort();
	var report=reports[props.latest?dates[dates.length-1]:props.date];
	if(!report)return h('p',{className:'chart__note'},'本复盘日暂无后台视频采样。');
	var labels={'Views':'播放次数','Average Watch Time':'平均观看时长','Completion Rate':'完播率','Watch Time (hours)':'观看时长（小时）'};
	var keys=Object.keys(labels);
	var summary=report.summary||{};
	var videos=Array.isArray(report.videos)?report.videos:[];
	var library=Array.isArray(report.library)?report.library:[];
	var windowText=report.window?('账号近 '+String(report.window).replace('D','')+' 天'):'账号窗口未读到';
	var observedText=report.observed?String(report.observed).slice(0,16).replace('T',' ')+' 北京时间采样':'采样时间未记录';
	return h(Panel,{title:'X 视频播放分析'},
		h('p',null,windowText+' · '+observedText),
		report.scope?h('p',{className:'chart__note'},report.scope):null,
		h('div',{className:'searchstat'},keys.map(function(k){return h('div',{key:k,className:'metric'},h('span',{className:'metric__lab'},labels[k]),h('b',{className:'metric__val'},summary[k]??'—'));})),
		h('h3',null,'已发布日报 · 原帖后台'),
		h('div',{className:'tblwrap'},h('table',{className:'ctable'},h('thead',null,h('tr',null,
			['日报','视频播放','独立观看','帖子展示','参与','详情展开','资料访问','链接点击','采样时间'].map(function(t){return h('th',{key:t,scope:'col'},t);}))),
			h('tbody',null,(report.postAnalytics||[]).map(function(row){return h('tr',{key:row.url},
				h('td',null,h('a',{href:row.url},row.post||row.title||'—')),
				['视频播放','独立观看','帖子展示','参与','详情展开','资料访问','链接点击'].map(function(label,col){
					var metrics=row.metrics||{};
					var key=['视频浏览量','独立浏览量','展示量','参与','详情展开','个人资料访问量','链接点击量'][col];
					var value=metrics[key];
					if(col===0&&value==null)value=metrics['浏览量'];
					return h('td',{key:label,className:'ctable__num'},value??'—');}),
				h('td',null,row.observed?String(row.observed).slice(5,16).replace('T',' '):'—'));}))) ),
		h('h3',null,'近一周上传的视频 · 单片累计'),
		videos.length?h('div',{className:'tblwrap'},h('table',{className:'ctable'},h('thead',null,h('tr',null,['视频','上传日期','片长'].concat(keys.map(function(k){return labels[k];})).map(function(t){return h('th',{key:t,scope:'col'},t);}))),
			h('tbody',null,videos.map(function(v){return h('tr',{key:v.url},h('td',null,h('a',{href:v.url},v.title)),h('td',null,v.uploaded||'—'),h('td',null,v.length||'—'),keys.map(function(k){return h('td',{key:k,className:'ctable__num'},(v.metrics||{})[k]??'—');}));})))):h('p',{className:'chart__note'},'本次未取得单片累计列表，不补零。'),
		videos.length?h('details',null,h('summary',null,'各片观看设备与地区'),videos.map(function(v){return h('div',{key:v.url},h('strong',null,(v.title||'—')+' · '+(v.length||'—')),
			[['设备',v.devices||[]],['地区',v.countries||[]]].map(function(pair){return h('p',{key:pair[0]},pair[0]+'　'+((pair[1]||[]).map(function(x){return x.name+' '+x.value;}).join('　')||'—'));}));})):null,
		h('details',null,h('summary',null,'后台视频列表（'+library.length+' 条）'),library.length?h('ul',null,library.map(function(v){return h('li',{key:v.url},h('a',{href:v.url},v.label));})):h('p',{className:'chart__note'},'后台视频列表为空或未读到，按原件保留为空。')));
}
function Section(props){
	return h('section',{className:'sec',id:'sec-'+props.k,'data-sec':props.k},
		h('header',{className:'sec__head'},
		h('h2',{className:'sec__title'},props.title),
			props.note?h('p',{className:'sec__note'},props.note):null),
		props.children);
}

/* ---------- 主应用 ---------- */
function App(){
	var _i=useState(DATA.length?DATA.length-1:0); var idx=_i[0],setIdx=_i[1];
	var _tm=useState('visits'); var tMetric=_tm[0],setTMetric=_tm[1];
	var _sm=useState('impressions'); var sMetric=_sm[0],setSMetric=_sm[1];
	var _q=useState(''); var q=_q[0],setQ=_q[1];
	var _f=useState(''); var from=_f[0],setFrom=_f[1];
	var _t=useState(''); var to=_t[0],setTo=_t[1];
	var _a=useState('overview'); var active=_a[0],setActive=_a[1];

	var view=useMemo(function(){
		return DATA.filter(function(d){
			if(from&&d.date<from)return false;
			if(to&&d.date>to)return false;
			if(q){var hay=(d.summary||'')+' '+String(d.html||'').replace(/<[^>]+>/g,' ')+' '+d.date;
				if(hay.toLowerCase().indexOf(q.toLowerCase())<0)return false;}
			return true;});
	},[from,to,q]);
	var days=view;
	var cur=days.length?days[Math.min(idx,days.length-1)]:null;
	var curPos=cur?days.indexOf(cur):-1;
	var prev=curPos>0?days[curPos-1]:null;
	var next=curPos>=0&&curPos<days.length-1?days[curPos+1]:null;
	function go(d){var i=days.findIndex(function(x){return x.date===d;});if(i>=0)setIdx(i);}

	/* 分区锚点高亮 */
	useEffect(function(){
		if(reduced){return;}
		var secs=SECTIONS.map(function(s){return document.getElementById('sec-'+s.k);}).filter(Boolean);
		if(!('IntersectionObserver' in window)||!secs.length)return;
		var io=new IntersectionObserver(function(es){
			es.forEach(function(e){ if(e.isIntersecting) setActive(e.target.getAttribute('data-sec')); });
		},{rootMargin:'-20% 0px -70% 0px'});
		secs.forEach(function(s){io.observe(s);});
		return function(){io.disconnect();};
	},[]);

	useEffect(function(){
		function onk(e){if(e.target.tagName==='INPUT')return;
			if(e.key==='ArrowLeft'&&prev)setIdx(curPos-1);
			if(e.key==='ArrowRight'&&next)setIdx(curPos+1);}
		window.addEventListener('keydown',onk);return function(){window.removeEventListener('keydown',onk);};
	},[curPos,prev,next]);

	var tmt=METRICS.filter(function(x){return x.k===tMetric;})[0];
	var smt=METRICS.filter(function(x){return x.k===sMetric;})[0];
	var m=(cur&&cur.metrics)||{},pm=(prev&&prev.metrics)||{};
	var tr=(cur&&cur.traffic)||{},col=(cur&&cur.collection)||{};
	var zhBlog=num(m.zhBlog),enBlog=num(m.enBlog),admin=num(tr.admin),total=num(tr.total);
	var nonAdmin=(total!=null&&admin!=null)?Math.max(total-admin,0):num(m.visits);
	var impr=num(m.impressions),clk=num(m.clicks),ctr=(impr&&clk!=null)?(clk/impr*100):null;

	function scrollTo(k){var el=document.getElementById('sec-'+k);
		if(el) el.scrollIntoView({behavior:reduced?'auto':'smooth',block:'start'});
		setActive(k);}

	return h(React.Fragment,null,
		/* 日期导航 + 分区锚点 */
		h('div',{className:'subnav'},
			h('div',{className:'dnav'},
				h('button',{className:'pbtn',disabled:!prev,onClick:function(){if(prev)setIdx(curPos-1);}},'← 前一天'),
				h('span',{className:'datenow'},cur?cur.date:'—'),
				h('button',{className:'pbtn',disabled:!next,onClick:function(){if(next)setIdx(curPos+1);}},'后一天 →'),
				h('button',{className:'pbtn pbtn--acc',onClick:function(){setQ('');setFrom('');setTo('');setIdx(DATA.length-1);}},'最新')),
			h('nav',{className:'secnav'},SECTIONS.map(function(s){
				return h('button',{key:s.k,className:'secnav__chip'+(active===s.k?' on':''),onClick:function(){scrollTo(s.k);}},s.zh);}))),

		h('main',{className:'flow'},

		/* ========== 总览 ========== */
		h(Section,{k:'overview',title:'总览',note:cur?(cur.date+' 当日核心数据与结论'):''},
			h('div',{className:'mgrid mgrid--5'},
				METRICS.map(function(x){
						return h('button',{key:x.k,className:'metric'+((x.kind==='gsc'?sMetric:tMetric)===x.k?' on':''),onClick:function(){(x.kind==='gsc'?setSMetric:setTMetric)(x.k);scrollTo(x.kind==='gsc'?'search':'traffic');}},
						h('span',{className:'metric__lab'},x.zh),
						h('span',{className:'metric__val'+(num(m[x.k])==null?' metric__val--na':'')},fmt(num(m[x.k]))),
						h(Delta,{cur:num(m[x.k]),prev:num(pm[x.k])}),
						h('span',{className:'metric__sub'},x.src));
				})),
			cur?h('p',{className:'ov__lead'},
				h('span',{className:'ov__date'},cur.date),
				h('span',{className:'ov__sum'},cur.summary||''),
				h('button',{className:'pbtn pbtn--mini',onClick:function(){scrollTo('review');}},'复盘详情 ↓')):null),

		/* ========== 流量与来源 ========== */
		h(Section,{k:'traffic',title:'流量与来源',note:'单日站点访问（不含后台）趋势与进站渠道构成'},
			h(Panel,{title:'访问趋势'},
				h('div',{className:'tabs'},METRICS.slice(0,3).map(function(x){
						return h('button',{key:x.k,className:'tab'+(tMetric===x.k?' on':''),onClick:function(){setTMetric(x.k);}},x.zh);})),
				h(TrendChart,{metric:tmt,days:days,cur:cur,onPick:go})),
			h('div',{className:'grid2'},
				h(ChannelChart,{key:cur&&cur.date,date:cur&&cur.date,latestReview:cur===DATA[DATA.length-1]}),
				h('div',{className:'col'},
					h(Panel,{title:'中英文博客'},
						(zhBlog!=null||enBlog!=null)
							?h(BigShare,{items:[{k:'zh',label:'中文',v:zhBlog,color:'var(--accent)'},{k:'en',label:'英文',v:enBlog,color:'var(--ink)'}]})
							:h('div',{className:'vempty'},'当日无博客访问数据')),
					(tr.admin!=null||tr.total!=null||tr.requests!=null)?h(Panel,{title:'访问构成'},
						h(BigShare,{items:[{k:'pub',label:'非后台',v:nonAdmin,color:'var(--accent)'},{k:'adm',label:'后台',v:admin,color:'var(--line)'}]}),
						h('div',{className:'tots'},
							h('span',{className:'tots__item'},'总访问 ',h('b',null,fmt(total))),
							h('span',{className:'tots__item'},'请求 ',h('b',null,fmt(tr.requests))))):null))),

		/* ========== 搜索 ========== */
		h(Section,{k:'search',title:'自然搜索表现',note:'按渠道分别观察；不同窗口不合计'},
            h(Panel,{title:'搜索渠道对照'},
                h('div',{style:{overflowX:'auto'}},h('table',{className:'ctable'},
                    h('thead',null,h('tr',null,['来源','展示','点击','点击率','统计窗口与限制'].map(function(label){return h('th',{key:label},label);}))),
                    h('tbody',null,[
                        ['Google Search Console',impr,clk,(cur&&cur.gscWindow)||'未记录'],
                        ['Bing Webmaster Tools',((cur&&cur.bingSearch)||{}).impressions,((cur&&cur.bingSearch)||{}).clicks,((cur&&cur.bingSearch)||{}).window||'无当期读数']
                    ].map(function(row){return h('tr',{key:row[0]},h('th',{scope:'row'},row[0]),h('td',null,fmt(num(row[1]))),h('td',null,fmt(num(row[2]))),h('td',null,row[1]>0&&num(row[2])!=null?(100*row[2]/row[1]).toFixed(1)+'%':'—'),h('td',null,row[3]));}))))),
            h(Panel,{title:'Google 搜索趋势'},
				h('div',{className:'tabs'},METRICS.slice(3).map(function(x){
						return h('button',{key:x.k,className:'tab'+(sMetric===x.k?' on':''),onClick:function(){setSMetric(x.k);}},x.zh);})),
				h(TrendChart,{metric:smt,days:days,cur:cur,onPick:go}))),

		/* ========== 内容与视频 ========== */
		h(Section,{k:'content',title:'内容与视频',note:'采集盘点与平台播放'},
			h('div',{className:'grid2'},
				h(Panel,{title:'采集盘点'},
					(col.posts!=null||col.candidates!=null||col.cards!=null)
						?h('div',null,
							h('div',{className:'cstat'},
								(function(){
									var arr=[{lab:'去重原帖',v:num(col.posts),color:'var(--accent)'},
										{lab:'候选',v:num(col.candidates),color:'var(--accent-ink)'},
										{lab:'卡片',v:num(col.cards),color:'var(--ink)'}];
									var mx=Math.max.apply(null,arr.map(function(x){return x.v||0;}).concat([1]));
									return arr.map(function(x){
										var w=(x.v!=null)?Math.max(2,x.v/mx*100):0;
										return h('div',{key:x.lab,className:'cstat__item'},
											h('span',{className:'cstat__top'},
												h('span',{className:'cstat__lab'},x.lab),
												h('b',{className:'cstat__val'},x.v!=null?fmt(x.v):'—')),
											h('span',{className:'cstat__track'},
												h('span',{className:'cstat__fill',style:{width:w+'%',background:x.color}})));});})()),
							h('p',{className:'chart__note'},'各阶段当日盘点，非转化漏斗'))
						:h('div',{className:'vempty'},'当日无采集数据')),
				h(Panel,{title:'视频曝光与播放'},
					cur?h(PostViews,{date:cur.date,latest:cur===DATA[DATA.length-1]}):null,
					(cur&&Array.isArray(cur.video)&&cur.video.length)
						?h('div',{className:'vlist'},cur.video.map(function(v,i){
							return h('div',{key:i,className:'vitem'},
								h('span',{className:'vitem__plat'},v.platform||'平台'),
								h('span',{className:'vitem__post',title:v.post||''},v.post||'—'),
								h('span',{className:'vitem__num'},
									h('b',{className:'vitem__plays'},v.plays!=null?fmt(v.plays):'—'),
									h('span',{className:'vitem__lab'},'次')),
								h('span',{className:'vitem__obs'},(v.observed||'').replace('T',' ').slice(5,16)));}))
						:null)),
			cur?h(VideoAnalytics,{date:cur.date,latest:cur===DATA[DATA.length-1]}):null),

		/* ========== 复盘与行动 ========== */
		h(Section,{k:'review',title:'复盘与行动',note:'完整日志、次日行动与证据来源'},
			h(RevCard,{day:cur}),
			h(Panel,{title:'次日行动',cls:'sec__panel'},
				(cur&&Array.isArray(cur.actions)&&cur.actions.length)
					?h('div',{className:'actions'},
						cur.actions.map(function(a,i){
							return h('div',{key:i,className:'act'},
								h('div',{className:'act__top'},
									h('span',{className:'act__owner'},a.owner||'跟进')),
								h('div',{className:'act__task'},a.task||'—'),
								a.note?h('div',{className:'act__more'},a.note):null);
						}))
					:h('div',{className:'vempty'},'当日无行动项')),
			h(Panel,{title:'区间 · 查找',cls:'sec__panel'},
				h('div',{className:'ctrl'},
					h('label',null,'从 ',h('input',{type:'date',value:from,min:DATA.length?DATA[0].date:'',max:DATA.length?DATA[DATA.length-1].date:'',onChange:function(e){setFrom(e.target.value);setIdx(0);}})),
					h('label',null,'到 ',h('input',{type:'date',value:to,min:DATA.length?DATA[0].date:'',max:DATA.length?DATA[DATA.length-1].date:'',onChange:function(e){setTo(e.target.value);setIdx(0);}})),
					h('input',{type:'search',value:q,placeholder:'关键词找日志…','aria-label':'搜索复盘内容',onInput:function(e){setQ(e.target.value);setIdx(0);}})),
				h('p',{className:'chart__note'},'共 ',h('b',null,days.length),' / '+DATA.length+' 天'+(q?' · 关键词「'+q+'」':''))))
		)
	);
}

ReactDOM.createRoot(document.getElementById('root')).render(h(App));
})();
