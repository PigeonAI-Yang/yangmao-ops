import React,{useEffect,useRef} from "react";

export type Point={time:number; label:string; value:number};
const dayLabel=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",month:"2-digit",day:"2-digit"});
export function Trend({name,points,start,end,theme}:{name:string;points:Point[];start:number;end:number;theme:string}){
  const ref=useRef<HTMLCanvasElement>(null),tip=useRef<HTMLOutputElement>(null);
  const last=points.at(-1),missing=last?last.time<end:true;
  useEffect(()=>{
    const c=ref.current,ctx=c?.getContext("2d"),out=tip.current;
    if(!c||!ctx||!out)return;
    let active=-1,xs:number[]=[];
    const fmt=(v:number)=>v.toLocaleString("zh-CN",{maximumFractionDigits:2});
    const draw=()=>{
      const {width:w,height:h}=c.getBoundingClientRect();if(!w||!h)return;
      const dpr=devicePixelRatio||1;c.width=Math.round(w*dpr);c.height=Math.round(h*dpr);ctx.setTransform(c.width/w,0,0,c.height/h,0,0);
      const st=getComputedStyle(c),color=(s:string)=>st.getPropertyValue(s).trim();ctx.font="12px "+st.fontFamily;
      const values=points.map(p=>p.value),lo=values.length?Math.min(...values):0,hi=values.length?Math.max(...values):0,pad=Math.max((hi-lo)*.12,Math.abs(lo)*.015,1);
      const min=Math.max(lo>=0?0:-Infinity,lo-pad),max=hi+pad;
      const left=values.length?Math.ceil(Math.max(ctx.measureText(fmt(max)).width,ctx.measureText(fmt(min)).width))+9:8,right=Math.max(left+1,w-8),top=12,bottom=h-27;
      const y=(v:number)=>bottom-(v-min)/(max-min)*(bottom-top);
      // Use readable axis intervals without rounding the samples themselves.
      const target=(max-min)/3,base=10**Math.floor(Math.log10(target));
      const counts=values.every(Number.isInteger);
      const step=Math.max(counts?1:0,([1,2,2.5,5,10].find(n=>n*base>=target&&(!counts||Number.isInteger(n*base)))??10)*base);
      const ticks=Array.from({length:Math.max(0,Math.floor(max/step)-Math.ceil(min/step)+1)},(_,i)=>(Math.ceil(min/step)+i)*step);
      for(const v of values.length?ticks:[0,1/3,2/3,1]){
        ctx.strokeStyle=color("--line");ctx.beginPath();ctx.moveTo(left,y(v));ctx.lineTo(right,y(v));ctx.stroke();
        if(values.length){ctx.textAlign="right";ctx.textBaseline="middle";ctx.fillStyle=st.color;ctx.fillText(fmt(v),left-5,y(v))}
      }
      const xAt=(time:number)=>left+(right-left)*(time-start)/Math.max(1,end-start);
      xs=points.map(p=>xAt(p.time));
      const tail=last?xAt(last.time):left;
      if(missing && right-tail>3){
        ctx.save();ctx.strokeStyle=st.color;ctx.setLineDash([4,4]);ctx.beginPath();ctx.moveTo(tail,bottom);ctx.lineTo(right,bottom);ctx.stroke();ctx.restore();
        if(right-tail>78){
          ctx.fillStyle=st.color;ctx.textAlign="center";ctx.textBaseline="middle";
          ctx.fillText("暂无采样",(tail+right)/2,last?bottom-13:(top+bottom)/2);
        }
      }
      const accent=color("--chart-accent")||color("--accent");if(/^#[0-9a-f]{6}$/i.test(accent)&&points.length>1){const g=ctx.createLinearGradient(0,top,0,bottom);g.addColorStop(0,accent+"38");g.addColorStop(1,accent+"00");ctx.fillStyle=g;ctx.beginPath();ctx.moveTo(xs[0],bottom);points.forEach((p,i)=>ctx.lineTo(xs[i],y(p.value)));ctx.lineTo(xs[xs.length-1],bottom);ctx.closePath();ctx.fill()}
       ctx.lineWidth=accent?2.5:2;ctx.lineJoin="round";ctx.strokeStyle=accent||color("--link");ctx.beginPath();points.forEach((p,i)=>{if(i)ctx.lineTo(xs[i],y(p.value));else ctx.moveTo(xs[i],y(p.value))});ctx.stroke();
      points.forEach((p,i)=>{ctx.beginPath();const latest=i===points.length-1;if(latest&&accent){ctx.save();ctx.globalAlpha=.22;ctx.fillStyle=accent;ctx.beginPath();ctx.arc(xs[i],y(p.value),8,0,2*Math.PI);ctx.fill();ctx.restore();ctx.beginPath()}ctx.arc(xs[i],y(p.value),active===i||latest?4.5:3.5,0,2*Math.PI);ctx.fillStyle=active===i||latest?(accent||color("--link")):color("--panel");ctx.fill();ctx.stroke();
      });
      ctx.fillStyle=st.color;ctx.textBaseline="bottom";ctx.textAlign="left";ctx.fillText(dayLabel.format(start),Math.max(0,left-4),h-2);
      ctx.textAlign="right";ctx.fillText(dayLabel.format(end),right,h-2);
      out.hidden=active<0;out.textContent=active<0?"":points[active].label+" · "+fmt(points[active].value);
    };
    const set=(i:number)=>{if(i!==active){active=i;draw()}};
    c.onpointermove=e=>{const x=e.clientX-c.getBoundingClientRect().left;if(xs.length)set(x>xs[xs.length-1]+8||x<xs[0]-8?-1:xs.reduce((a,b,i)=>Math.abs(xs[a]-x)<Math.abs(b-x)?a:i,0))};
    c.onblur=c.onpointerleave=()=>set(-1);
    c.onkeydown=e=>{if(e.key==="Escape")set(-1);if(points.length&&["ArrowRight","ArrowLeft"].includes(e.key)){e.preventDefault();set(Math.max(0,Math.min(points.length-1,active+(e.key==="ArrowRight"?1:-1))))}};
    const size=new ResizeObserver(draw);size.observe(c);draw();return ()=>{size.disconnect();c.onpointermove=c.onblur=c.onpointerleave=c.onkeydown=null};
  },[points,name,theme,start,end,last,missing]);
  const description=last?points.map(p=>p.label+"："+p.value).join("；")+(missing?"。最后一次读数之后暂无采样。":""):"所选时段暂无采样。";
  return <figure className="chart-figure"><canvas tabIndex={last?0:undefined} ref={ref} role="img" aria-label={name+"。"+description}/><output ref={tip} className="chart-value" hidden/></figure>
}
