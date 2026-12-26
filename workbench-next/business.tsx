import React,{useState} from "react";
import type {FrameProps} from "../ui/main";
import {Insights} from "../ui/operations";
import {VideoWorkRegistry} from "../ui/video-registry";
import {VideoStats,videoRunLabels} from "../ui/video-stats";
import {Pager,Sheet,bjTime} from "./controls";
import {DataTable} from "./data-table";
import {Badge,Button,EmptyState,LinkAction,PageHeader,Panel,Segmented} from "./primitives";

export function Business({date,day}:Pick<FrameProps,"date"|"day"|"error">){
  const [range,days]=useState("7");
  const [workPage,go]=useState(0);
  const [sheet,open]=useState("");

  const metrics=day?.video_metrics;
  const jobs=metrics?.jobs||[];
  const end=Date.parse(date+"T00:00:00+08:00")+864e5;
  const start=end-Number(range)*864e5;
  const latest=new Map<string,NonNullable<typeof metrics>["samples"][number]>();
  for(const s of metrics?.samples||[]){
    const stamp=Date.parse(s.observed_at||"");
    if(s.platform!=="bilibili"||s.metric!=="bilibili_creator_plays"||s.precision!=="creator_exact"||!(stamp>=start&&stamp<end))continue;
    const key=JSON.stringify([s.account,s.work_id]);
    if(!latest.has(key)||stamp>Date.parse(latest.get(key)!.observed_at!))latest.set(key,s);
  }
  const works=[...latest.values()].sort((a,b)=>b.value-a.value);
  const wc=Math.ceil(works.length/3);
  const wp=Math.min(workPage,Math.max(0,wc-1));
  const max=Math.max(1,...works.map(s=>s.value));
  const report=day?.insights?.weekly;

  return (
    <div className="view" data-view="business">
      <PageHeader
        title="经营"
        subtitle={`${date} · 北京`}
        actions={
          <>
            <Button onClick={()=>open("指标明细")}>指标明细</Button>
            <Button onClick={()=>open("作品登记")}>作品登记</Button>
            <Button variant="primary" onClick={()=>open("经营报告")}>经营报告</Button>
          </>
        }
      />

      <Panel
        title="视频班次"
        flush
        meta={<Badge>{jobs.length} 班</Badge>}
      >
        <DataTable
          label="视频班次"
          data={jobs}
          rowKey={j=>j.slot}
          cols={[
            {key:"slot",label:"班次",weight:9,long:true},
            {key:"plan",label:"计划时刻",weight:5},
            {key:"done",label:"最近回收",weight:5},
            {key:"receipt",label:"回执",weight:4},
          ]}
          cell={(j,c)=>{
            if(c.key==="slot")return <span className="dt-text" title={j.slot}>{(j.slot.includes("bili")?"B 站":j.slot.includes("youtube")?"YouTube":j.slot.includes("wechat")?"视频号":j.slot.includes("-x-")?"X":j.slot)+" · "+(j.slot.startsWith("manual")?"手动":j.slot.endsWith("late")?"夜班":"晚班")}</span>;
            if(c.key==="plan")return bjTime(j.scheduled_for);
            if(c.key==="done")return bjTime(j.finished_at);
            return <Button variant="link" size="sm" onClick={()=>open(j.slot)}>{videoRunLabels[j.state]||j.state} ›</Button>;
          }}
          emptyText="当日没有登记视频班次。"
        />
      </Panel>

      <div className="columns two">
        <Panel
          title="作品表现"
          meta={<span className="ds-note">B 站 · 最近播放量</span>}
          actions={
            <Segmented
              label="统计范围"
              value={range}
              options={[{value:"7",label:"近 7 天"},{value:"30",label:"近 30 天"}]}
              onChange={k=>{days(k);go(0)}}
            />
          }
        >
          {works.length>0?(
            <div className="ds-stack">
              {works.slice(wp*3,wp*3+3).map(s=>(
                <div className="ds-bar-row" key={s.work_id}>
                  <LinkAction variant="link" size="sm" className="ellipsis" href={s.url} target="_blank" rel="noreferrer" title={s.work_id}>
                    {s.episode} · {s.work_id}
                  </LinkAction>
                  <progress className="ds-progress" value={s.value} max={max}/>
                  <strong className="mono">{s.value.toLocaleString("zh-CN")}</strong>
                </div>
              ))}
            </div>
          ):(
            <EmptyState text={day?"所选时段没有已核实的作品播放读数。":"正在读取作品数据…"}/>
          )}
          <Pager n={wp} count={wc} go={go} label="作品"/>
        </Panel>

        <Panel
          title="洞察与后续"
          meta={report?<Badge>{report.date} 周报</Badge>:undefined}
          actions={<Button variant="link" size="sm" onClick={()=>open("经营报告")}>查看报告与后续 ›</Button>}
        >
          {report?(
            <div className="ds-stack">
              {[...(report.summary||[]).slice(0,2),...(report.actions||[]).slice(0,2)].map((x,i)=>(
                <p className="ds-note clipped" key={i}>{x}</p>
              ))}
            </div>
          ):(
            <EmptyState text="暂无周报。"/>
          )}
        </Panel>
      </div>

      {sheet&&(
        <Sheet title={jobs.some(j=>j.slot===sheet)?"班次回执":sheet} close={()=>open("")}>
          {sheet==="作品登记"?<VideoWorkRegistry date={date} metrics={metrics}/>
            :sheet==="指标明细"?<VideoStats data={metrics}/>
            :sheet==="经营报告"?<Insights date={date} data={day?.insights} followups={day?.followups}/>
            :metrics?<VideoStats data={{...metrics,jobs:jobs.filter(j=>j.slot===sheet),samples:[],platforms:[]}}/>:null}
        </Sheet>
      )}
    </div>
  );
}
