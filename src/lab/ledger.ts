import {check,type Source} from "../tape/lines.js";
import {compare} from "../tape/fields.js";
import {type Header,type Transaction} from "../tape/transactions.js";
import {type Registry} from "./registry.js";
import {calibrate,spread,type Note,type Corrected} from "./calibration.js";
import {integrate,type PhaseResult} from "./energy.js";
import {buildLoop,type LoopView} from "./loop.js";

export interface Result {
  header:Header;
  state:"eligible"|"over_limit"|"needs_review"|"void";
  end:Source;
  lines:Source[];
  phases:PhaseResult[];
  notes:Note[];
  mwms:number|null;
  rawPoints:number;
  acceptedPoints:number;
  bounds:ReturnType<typeof spread>;
  family:string;
  specimenLabel:string;
  /** 同一试验号按登记回路合并后的核对视图（单表试验为 single 视图）。 */
  loop?:LoopView;
}

export interface Receipt {
  run:string;
  bench:string;
  seq:number;
  /** 本份来件对应的仪表；回路试验的每一路各有一张收件。 */
  meter?:string;
  status:"accepted"|"duplicate"|"void";
  from:number;
  to:number;
  source:Source;
  original:Source;
}

interface ChannelEntry {
  meter:string;
  semantic:string;
  packet:Transaction;
  result:Result;
}

interface RunIdentity {
  bench:string;
  specimen:string;
  protocol:string;
  started:number;
  seq:number;
}

interface RunRecord {
  run:string;
  identity:RunIdentity;
  channels:Map<string,ChannelEntry>;
  order:string[];
  aggregate:Result;
  view:LoopView;
}
function build(packet:Transaction,registry:Registry):Result{
  const {header,points,comments,end}=packet;
  const assignment=registry.authenticate(header);
  const base={header,end,lines:[header.source,...points.map(p=>p.source),...comments.map(c=>c.source),end]
    .sort((a,b)=>a.from-b.from),rawPoints:points.length, family:assignment.sample.family,
    specimenLabel:assignment.sample.label};
  if(packet.state==="void"){
    return {...base,state:"void",phases:[],notes:[],mwms:null,acceptedPoints:0,bounds:null};
  }
  const {values,notes:calibrationNotes}=calibrate(packet,assignment);
  const blocked=new Set(calibrationNotes.map(note=>note.tick));
  // Keep invalid observations as boundaries. A measurement on either side is
  // insufficient to infer the power during an excluded stretch.
  const windows:Corrected[][]=[[]];
  let remaining=0;
  for(const point of points){
    if(blocked.has(point.tick)){
      if(windows.at(-1)!.length) windows.push([]);
    }else{
      windows.at(-1)!.push(values[remaining++]);
    }
  }
  const accounted=integrate(windows,assignment.method);
  const {phases,mwms:energy}=accounted;
  const notes=[...calibrationNotes,...accounted.notes];
  const state=notes.some(note=>note.code!=="total_limit"&&note.code!=="phase_limit")?
    "needs_review":notes.length?"over_limit":"eligible";
  return {...base,state,phases,notes,mwms:energy,acceptedPoints:values.length,bounds:spread(values)};
}

export class Ledger {
  private readonly byRun=new Map<string,RunRecord>();
  private readonly byBench=new Map<string,{sequence:number;start:number}>();
  private readonly receipts:Receipt[]=[];
  private readonly indexedLines=new Map<number,Source>();
  private points=0;

  constructor(readonly registry:Registry){}

  submit(packet:Transaction){
    const {run,bench,seq,started,source}=packet.header;
    check(this.receipts.length<1500,"run_limit",source.from,"单份来件包含过多试验");
    const existing=this.byRun.get(run);
    if(existing){
      const channel=existing.channels.get(packet.header.meter);
      if(channel){
        check(channel.semantic===packet.semantic,"run_conflict",source.from,"同编号同仪表的试验与此前记录不同");
        this.receipts.push({run,bench,seq,meter:packet.header.meter,status:"duplicate",from:source.from,
          to:packet.end.to,source,original:channel.result.header.source});
        this.indexedLines.set(source.from,source);
        return;
      }
      const identity=existing.identity;
      check(identity.bench===bench&&identity.specimen===packet.header.specimen&&
        identity.protocol===packet.header.protocol&&identity.started===started&&identity.seq===seq,
        "channel_identity",source.from,"同一试验号的各仪表分路必须对应同一次试验登记");
      check(this.points+packet.points.length<=65_536,"point_total",source.from,"来件读数超过总容量");
      const result=build(packet,this.registry);
      existing.channels.set(packet.header.meter,{meter:packet.header.meter,semantic:packet.semantic,packet,result});
      existing.order.push(packet.header.meter);
      this.points+=packet.points.length;
      this.receipts.push({run,bench,seq,meter:packet.header.meter,
        status:result.state==="void"?"void":"accepted",from:source.from,to:packet.end.to,source,original:source});
      for(const item of result.lines) this.indexedLines.set(item.from,item);
      this.refresh(existing);
      return;
    }
    const last=this.byBench.get(bench);
    check(seq===(last?.sequence??0)+1&&(!last||last.start<=started),"run_sequence",source.from,"试验台编号或时间不连续");
    check(this.points+packet.points.length<=65_536,"point_total",source.from,"来件读数超过总容量");
    const result=build(packet,this.registry);
    const record:RunRecord={
      run,
      identity:{bench,specimen:packet.header.specimen,protocol:packet.header.protocol,started,seq},
      channels:new Map([[packet.header.meter,{meter:packet.header.meter,semantic:packet.semantic,packet,result}]]),
      order:[packet.header.meter],
      aggregate:result,
      view:undefined as unknown as LoopView
    };
    this.byRun.set(run,record);
    this.byBench.set(bench,{sequence:seq,start:started});
    this.points+=packet.points.length;
    this.receipts.push({run,bench,seq,meter:packet.header.meter,
      status:result.state==="void"?"void":"accepted",from:source.from,to:packet.end.to,source,original:source});
    for(const item of result.lines) this.indexedLines.set(item.from,item);
    this.refresh(record);
  }

  private refresh(record:RunRecord){
    const method=this.registry.requireProtocol(record.identity.protocol);
    const circuits=this.registry.roster().circuits;
    const input={run:record.run,identity:record.identity,
      channels:record.order.map(meter=>record.channels.get(meter)!)};
    const {aggregate,view}=buildLoop(input,circuits,method);
    aggregate.loop=view;
    record.aggregate=aggregate;
    record.view=view;
  }

  results(){
    return [...this.byRun.values()].map(row=>row.aggregate)
      .sort((a,b)=>compare(a.header.bench,b.header.bench)||a.header.seq-b.header.seq);
  }

  result(id:string){
    const known=this.byRun.get(id);
    check(known,"run_unknown",0,"没有已受理的此项试验");
    return known.aggregate;
  }

  runView(id:string):LoopView{
    const known=this.byRun.get(id);
    check(known,"run_unknown",0,"没有已受理的此项试验");
    return known.view;
  }

  views():LoopView[]{
    return [...this.byRun.values()].map(row=>row.view);
  }

  /** 同一试验号下每一路仪表各自的单表核算结果（用于仪表维度统计与原始证明）。 */
  channelsOf(id:string):Result[]{
    const known=this.byRun.get(id);
    check(known,"run_unknown",0,"没有已受理的此项试验");
    return known.order.map(meter=>known.channels.get(meter)!.result);
  }

  /** 全部已受理仪表分路的单表结果。 */
  channelResults():Result[]{
    return [...this.byRun.values()].flatMap(record=>record.order.map(meter=>record.channels.get(meter)!.result));
  }

  history(){return [...this.receipts];}
  source(from:number){return this.indexedLines.get(from);}
}
