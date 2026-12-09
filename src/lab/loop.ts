import {type Source} from "../tape/lines.js";
import {type Note} from "./calibration.js";
import {type Slice} from "./energy.js";
import {type Protocol} from "./registry.js";
import {type Circuit,CircuitBranch} from "./circuit.js";
import type {Result} from "./ledger.js";

/** 台账中同一试验号下的一路仪表记录（每路一块表、一份已办结来件）。 */
export interface LoopChannelInput {
  meter:string;
  result:Result;
}

export interface LoopIdentity {
  bench:string;
  specimen:string;
  protocol:string;
  started:number;
  seq:number;
}

export interface LoopRunInput {
  run:string;
  identity:LoopIdentity;
  channels:LoopChannelInput[];
}

export interface LoopSourceRef {
  from:number;
  to:number;
  bodyTo:number;
  line:number;
  sha256:string;
}

export interface LoopSegmentView {
  phase:string;
  from:number;
  to:number;
  /** 本分段最终采用的整机校准功率（mW）：总表优先，总表缺口且全部分路同期覆盖时为分路之和。 */
  mw:number;
  energyMwms:number;
  basis:"total"|"branches";
  thresholdMw:number;
  total:null|{mw:number;source:LoopSourceRef};
  branches:Array<{meter:string;role:string;mw:number;source:LoopSourceRef}>;
  /** 总表功率减分路合计；仅在总表与全部分路同期覆盖时给出。 */
  deltaMw:number|null;
  deviation:boolean;
  /** 本分段未能同期覆盖的登记支路（绝不按零猜测）。 */
  missing:Array<{meter:string;role:string}>;
}

export interface LoopDeviation {
  phase:string;
  from:number;
  to:number;
  totalMw:number;
  branchMw:number;
  deltaMw:number;
  limitMw:number;
  totalSource:LoopSourceRef;
  branchSources:LoopSourceRef[];
}

export interface LoopPhaseView {
  id:string;
  from:number;
  to:number;
  covered:number;
  required:number;
  mwms:number;
  cap:number;
  totalMwms:number;
  branchFillMwms:number;
  segments:LoopSegmentView[];
  deviations:LoopDeviation[];
  maxAbsDeltaMw:number|null;
  affected:boolean;
}

export interface LoopChannelView {
  meter:string;
  role:string;
  roleLabel:string|null;
  expected:boolean;
  received:boolean;
  state:Result["state"]|null;
  rawPoints:number;
  acceptedPoints:number;
  end:LoopSourceRef|null;
  notes:Note[];
}

export type LoopStatus="single"|"unmatched"|"incomplete"|"void"|"review"|"deviation"|"filled"|"reconciled";

export interface LoopView {
  run:string;
  circuitId:string|null;
  bench:string;
  specimen:string;
  protocol:string;
  started:number;
  seq:number;
  status:LoopStatus;
  state:Result["state"];
  mwms:number|null;
  channels:LoopChannelView[];
  missing:Array<{meter:string;role:string}>;
  phases:LoopPhaseView[];
  findings:Note[];
  affectedPhases:string[];
}

interface CircuitMatch {
  circuit:Circuit;
  missing:Array<{meter:string;role:string}>;
}

function matchCircuit(identity:LoopIdentity,meters:Set<string>,circuits:Circuit[]):CircuitMatch|null {
  for(const circuit of circuits){
    if(circuit.bench!==identity.bench) continue;
    if(circuit.protocol!==null&&circuit.protocol!==identity.protocol) continue;
    const expected=[{meter:circuit.root,role:"root"},...circuit.branches.map(b=>({meter:b.meter,role:b.role}))];
    const expectedIds=new Set(expected.map(item=>item.meter));
    const hasExtra=[...meters].some(meter=>!expectedIds.has(meter));
    if(hasExtra) continue;
    const missing=expected.filter(item=>!meters.has(item.meter));
    return {circuit,missing};
  }
  return null;
}

function covering(slices:Slice[],a:number,b:number):Slice|null {
  let lo=0;
  let hi=slices.length;
  while(lo<hi){
    const mid=(lo+hi)>>1;
    if(slices[mid].from<=a) lo=mid+1;
    else hi=mid;
  }
  const candidate=slices[lo-1];
  return candidate&&candidate.from<=a&&candidate.to>=b?candidate:null;
}

function toleranceFor(circuit:Circuit,branchSumMw:number):number{
  return circuit.toleranceMw+Math.floor(branchSumMw*circuit.tolerancePpm/1_000_000);
}

function mergeBounds(channels:LoopChannelInput[]):Result["bounds"]{
  let minTemperature:number|null=null;
  let maxTemperature:number|null=null;
  let minPower:number|null=null;
  let maxPower:number|null=null;
  for(const channel of channels){
    const bounds=channel.result.bounds;
    if(!bounds) continue;
    minTemperature=minTemperature===null?bounds.minTemperature:Math.min(minTemperature,bounds.minTemperature);
    maxTemperature=maxTemperature===null?bounds.maxTemperature:Math.max(maxTemperature,bounds.maxTemperature);
    minPower=minPower===null?bounds.minPower:Math.min(minPower,bounds.minPower);
    maxPower=maxPower===null?bounds.maxPower:Math.max(maxPower,bounds.maxPower);
  }
  return minTemperature===null||maxTemperature===null||minPower===null||maxPower===null?null:
    {minTemperature,maxTemperature,minPower,maxPower};
}

function sumPoints(channels:LoopChannelInput[],key:"rawPoints"|"acceptedPoints"){
  return channels.reduce((total,channel)=>total+channel.result[key],0);
}

function allLines(channels:LoopChannelInput[]):Source[]{
  return channels.flatMap(channel=>channel.result.lines).sort((a,b)=>a.from-b.from);
}

const HARD_FAULT_CODES=new Set(["outside_phase","calibration_ended","sensor_range","correction_negative"]);
const BLOCKING_LOOP_CODES=new Set(["loop_incomplete","loop_channel_void","loop_deviation","loop_branch_gap","loop_coverage"]);
const LIMIT_CODES=new Set(["phase_limit","total_limit"]);

function channelFaultNotes(channels:LoopChannelInput[]):Note[]{
  return channels.flatMap(channel=>channel.result.notes.filter(note=>HARD_FAULT_CODES.has(note.code)));
}

function simpleView(run:LoopRunInput,status:LoopStatus,state:Result["state"],mwms:number|null,
  channels:LoopChannelView[],phases:LoopPhaseView[],findings:Note[],affected:string[]):LoopView{
  const first=run.channels[0]?.result.header;
  return {run:run.run,circuitId:null,bench:run.identity.bench,specimen:run.identity.specimen,
    protocol:run.identity.protocol,started:run.identity.started,seq:run.identity.seq,status,state,mwms,
    channels,missing:[],phases,findings,affectedPhases:affected};
}

function channelViews(match:CircuitMatch|null,run:LoopRunInput):LoopChannelView[]{
  const byMeter=new Map(run.channels.map(channel=>[channel.meter,channel.result]));
  const expected:Array<{meter:string;role:string;label:string|null}>=match?
    [{meter:match.circuit.root,role:"root",label:"入口总表"},
      ...match.circuit.branches.map((b:CircuitBranch)=>({meter:b.meter,role:b.role,label:b.label}))]:[];
  const views:LoopChannelView[]=expected.map(item=>{
    const result=byMeter.get(item.meter)??null;
    return {meter:item.meter,role:item.role,roleLabel:item.label,expected:true,received:result!==null,
      state:result?.state??null,rawPoints:result?.rawPoints??0,acceptedPoints:result?.acceptedPoints??0,
      end:result?.end??null,notes:result?.notes??[]};
  });
  for(const channel of run.channels){
    if(expected.some(item=>item.meter===channel.meter)) continue;
    views.push({meter:channel.meter,role:channel.meter,roleLabel:null,expected:false,received:true,
      state:channel.result.state,rawPoints:channel.result.rawPoints,acceptedPoints:channel.result.acceptedPoints,
      end:channel.result.end,notes:channel.result.notes});
  }
  return views;
}

function phaseView(phase:Protocol["phases"][number],match:CircuitMatch,
  byMeter:Map<string,Result>,findings:Note[]):{view:LoopPhaseView;result:Result["phases"][number]} {
  const circuit=match.circuit;
  const slicesOf=(meter:string):Slice[]=>{
    const result=byMeter.get(meter);
    const phaseResult=result?.phases.find(p=>p.id===phase.id);
    return phaseResult?.intervals??[];
  };
  const rootSlices=slicesOf(circuit.root);
  const branchSlices=new Map<string,Slice[]>(circuit.branches.map(b=>[b.meter,slicesOf(b.meter)] as [string,Slice[]]));
  const boundary=new Set<number>([phase.from,phase.to]);
  const collect=(slices:Slice[])=>{for(const slice of slices){boundary.add(slice.from);boundary.add(slice.to);}};
  collect(rootSlices);
  for(const slices of branchSlices.values()) collect(slices);
  const ticks=[...boundary].sort((a,b)=>a-b);

  const segments:LoopSegmentView[]=[];
  const intervals:Slice[]=[];
  const deviations:LoopDeviation[]=[];
  let covered=0;
  let mwms=0;
  let totalMwms=0;
  let branchFillMwms=0;
  let maxAbsDelta:number|null=null;
  let branchGapRanges:Array<[number,number,string[]]>=[];
  let holeRanges:Array<{from:number;to:number;missing:Array<{meter:string;role:string}>}>=[];

  for(let i=0;i+1<ticks.length;i++){
    const a=ticks[i];
    const b=ticks[i+1];
    if(b<=a) continue;
    const rootSlice=covering(rootSlices,a,b);
    const branchCovered=circuit.branches.map(link=>({link,slice:covering(branchSlices.get(link.meter)!,a,b)}));
    const missingBranches=branchCovered.filter(item=>!item.slice)
      .map(item=>({meter:item.link.meter,role:item.link.role}));

    if(rootSlice){
      const branchParts=branchCovered.filter(item=>item.slice).map(item=>({
        meter:item.link.meter,role:item.link.role,mw:item.slice!.mw,source:item.slice!.source}));
      const energy=rootSlice.mw*(b-a);
      covered+=b-a;
      mwms+=energy;
      totalMwms+=energy;
      let delta:number|null=null;
      let deviation=false;
      let threshold=toleranceFor(circuit,branchParts.reduce((n,part)=>n+part.mw,0));
      if(missingBranches.length===0){
        const branchSum=branchParts.reduce((n,part)=>n+part.mw,0);
        delta=rootSlice.mw-branchSum;
        threshold=toleranceFor(circuit,branchSum);
        if(Math.abs(delta)>threshold){
          deviation=true;
          maxAbsDelta=maxAbsDelta===null?Math.abs(delta):Math.max(maxAbsDelta,Math.abs(delta));
          deviations.push({phase:phase.id,from:a,to:b,totalMw:rootSlice.mw,branchMw:branchSum,
            deltaMw:delta,limitMw:threshold,totalSource:rootSlice.source,
            branchSources:branchParts.map(part=>part.source)});
        }
      }else{
        branchGapRanges.push([a,b,missingBranches.map(item=>`${item.role}:${item.meter}`)]);
      }
      const sources=[rootSlice.source,...branchParts.map(part=>part.source)];
      segments.push({phase:phase.id,from:a,to:b,mw:rootSlice.mw,energyMwms:energy,basis:"total",
        thresholdMw:threshold,total:{mw:rootSlice.mw,source:rootSlice.source},
        branches:branchParts,deltaMw:delta,deviation,missing:missingBranches});
      intervals.push({from:a,to:b,mw:rootSlice.mw,mc:rootSlice.mc,intervalMwms:energy,
        source:rootSlice.source,sources,basis:"total"});
    }else if(missingBranches.length===0&&circuit.branches.length>0){
      // 总表缺口：只有全部登记支路在同一时段都有可用区间时，才用分路合计补齐。
      const parts=branchCovered.map(item=>({link:item.link,slice:item.slice!}));
      const machineMw=parts.reduce((n,part)=>n+part.slice.mw,0);
      const energy=machineMw*(b-a);
      covered+=b-a;
      mwms+=energy;
      branchFillMwms+=energy;
      segments.push({phase:phase.id,from:a,to:b,mw:machineMw,energyMwms:energy,basis:"branches",
        thresholdMw:0,total:null,
        branches:parts.map(part=>({meter:part.link.meter,role:part.link.role,mw:part.slice.mw,source:part.slice.source})),
        deltaMw:null,deviation:false,missing:[]});
      intervals.push({from:a,to:b,mw:machineMw,mc:parts[0]!.slice.mc,intervalMwms:energy,
        source:parts[0]!.slice.source,sources:parts.map(part=>part.slice.source),basis:"branches"});
    }else{
      const missing=[{meter:circuit.root,role:"root"},...missingBranches];
      holeRanges.push({from:a,to:b,missing});
    }
  }

  if(deviations.length){
    const first=deviations[0]!;
    findings.push({code:"loop_deviation",at:first.totalSource.from,tick:first.from,
      message:`阶段 ${phase.id} 总表与全部分路同期合计的偏差超过登记容差（最大 ${maxAbsDelta} mW），来源已保留，请值班员确认影响阶段`});
  }
  if(branchGapRanges.length){
    const ranges=branchGapRanges.map(([a,b,roles])=>`[${a},${b}) 缺 ${roles.join(",")}`).join("；");
    findings.push({code:"loop_branch_gap",at:0,tick:phase.from,
      message:`阶段 ${phase.id} 总表覆盖但部分分路未在同一时段覆盖，不能核对登记关系：${ranges}`});
  }
  if(holeRanges.length){
    const ranges=holeRanges.map(hole=>`[${hole.from},${hole.to})`).join("、");
    findings.push({code:"loop_coverage",at:0,tick:phase.from,
      message:`阶段 ${phase.id} 存在总表与全部分路都无法同期覆盖的区间 ${ranges}，整机耗能不能完整累计`});
  }
  if(mwms>phase.maxMwms){
    findings.push({code:"phase_limit",at:0,tick:phase.from,message:"此阶段整机累计电量超过协议限值"});
  }
  if(branchFillMwms>0){
    findings.push({code:"loop_filled",at:0,tick:phase.from,
      message:`阶段 ${phase.id} 总表缺口由全部登记支路同一时段的校准功率合计补齐 ${branchFillMwms} mW·ms，每个真实区间只累计一次`});
  }

  const view:LoopPhaseView={id:phase.id,from:phase.from,to:phase.to,covered,required:phase.to-phase.from,
    mwms,cap:phase.maxMwms,totalMwms,branchFillMwms,segments,deviations,maxAbsDeltaMw:maxAbsDelta,
    affected:deviations.length>0};
  const resultPhase:Result["phases"][number]={id:phase.id,from:phase.from,to:phase.to,covered,mwms,
    cap:phase.maxMwms,intervals};
  return {view,result:resultPhase};
}

function fallbackAggregate(run:LoopRunInput,channels:LoopChannelInput[],state:Result["state"],
  notes:Note[],phases:Result["phases"],mwms:number|null,view:LoopView):Result{
  const preferred=channels[0]!.result;
  return {header:preferred.header,state,end:preferred.end,lines:allLines(channels),phases,notes,
    mwms,rawPoints:sumPoints(channels,"rawPoints"),acceptedPoints:sumPoints(channels,"acceptedPoints"),
    bounds:mergeBounds(channels),family:preferred.family,specimenLabel:preferred.specimenLabel,loop:view};
}

/**
 * 按登记回路把同一试验号下的多路仪表记录合成一次完整试验。
 * 每个真实时段只选择一个权威功率来源（总表或全分路合计），绝不把缺失支路猜成零。
 */
export function buildLoop(run:LoopRunInput,circuits:Circuit[],method:Protocol):{aggregate:Result;view:LoopView}{
  const meters=new Set(run.channels.map(channel=>channel.meter));
  const match=matchCircuit(run.identity,meters,circuits);

  if(!match){
    const views=channelViews(null,run);
    if(run.channels.length===1){
      const channel=run.channels[0]!;
      const view=simpleView(run,"single",channel.result.state,channel.result.mwms,views,
        channel.result.phases.map(p=>({id:p.id,from:p.from,to:p.to,covered:p.covered,required:p.to-p.from,
          mwms:p.mwms,cap:p.cap,totalMwms:p.mwms,branchFillMwms:0,segments:[],deviations:[],
          maxAbsDeltaMw:null,affected:false})),channel.result.notes,[]);
      return {aggregate:{...channel.result,loop:view},view};
    }
    const notes:Note[]=[{code:"circuit_relation",at:0,tick:null,
      message:"同一试验号的多路仪表无法按登记的回路关系解释，不能合并为一次试验"}];
    const view=simpleView(run,"unmatched","needs_review",null,views,[],notes,[]);
    return {aggregate:fallbackAggregate(run,run.channels,"needs_review",notes,[],null,view),view};
  }

  const {circuit,missing}=match;
  const byMeter=new Map(run.channels.map(channel=>[channel.meter,channel.result]));
  const views=channelViews(match,run);
  const findings:Note[]=[];
  for(const item of missing){
    findings.push({code:"loop_incomplete",at:0,tick:null,
      message:`回路 ${circuit.id} 的登记材料未收齐：缺少 ${item.role} 表 ${item.meter} 的同期记录，不能写入正式结果`});
  }
  for(const channel of run.channels){
    if(channel.result.state==="void"){
      findings.push({code:"loop_channel_void",at:channel.result.end.from,tick:null,
        message:`回路仪表 ${channel.meter} 的来件已作废，该路材料不能参与完整试验`});
    }
  }
  findings.push(...channelFaultNotes(run.channels));

  const rootResult=byMeter.get(circuit.root)??null;
  if(rootResult&&rootResult.state==="void"){
    const view=simpleView(run,"void","void",null,views,[],findings,[]);
    return {aggregate:{...rootResult,loop:view},view};
  }

  const phaseViews:LoopPhaseView[]=[];
  const phaseResults:Result["phases"]=[];
  for(const phase of method.phases){
    const built=phaseView(phase,match,byMeter,findings);
    phaseViews.push(built.view);
    phaseResults.push(built.result);
  }
  const mwms=phaseResults.reduce((sum,p)=>sum+p.mwms,0);
  if(mwms>method.cap){
    findings.push({code:"total_limit",at:0,tick:null,message:"整机总电量超过整次试验限值"});
  }

  const affectedPhases=phaseViews.filter(p=>p.affected).map(p=>p.id);
  const hasBlocking=findings.some(note=>BLOCKING_LOOP_CODES.has(note.code)||HARD_FAULT_CODES.has(note.code));
  const hasLimit=findings.some(note=>LIMIT_CODES.has(note.code));
  const state:Result["state"]=hasBlocking?"needs_review":hasLimit?"over_limit":"eligible";

  let status:LoopStatus="reconciled";
  if(missing.length>0||run.channels.some(c=>c.result.state==="void")) status="incomplete";
  else if(channelFaultNotes(run.channels).length) status="review";
  else if(affectedPhases.length) status="deviation";
  else if(findings.some(n=>n.code==="loop_branch_gap"||n.code==="loop_coverage")) status="review";
  else if(phaseViews.some(p=>p.branchFillMwms>0)) status="filled";

  const rootChannel=byMeter.get(circuit.root)??null;
  const fallbackChannel=run.channels.slice().sort((a,b)=>a.meter<b.meter?-1:1)[0]!;
  const preferredResult=rootChannel??fallbackChannel.result;
  const header=preferredResult.header;
  const end=preferredResult.end;
  const view:LoopView={run:run.run,circuitId:circuit.id,bench:run.identity.bench,specimen:run.identity.specimen,
    protocol:run.identity.protocol,started:run.identity.started,seq:run.identity.seq,status,state,mwms,
    channels:views,missing,phases:phaseViews,findings,affectedPhases};
  const aggregate:Result={header,state,end,lines:allLines(run.channels),phases:phaseResults,notes:findings,
    mwms,rawPoints:sumPoints(run.channels,"rawPoints"),acceptedPoints:sumPoints(run.channels,"acceptedPoints"),
    bounds:mergeBounds(run.channels),family:preferredResult.family,specimenLabel:preferredResult.specimenLabel,loop:view};
  return {aggregate,view};
}

/** 语义别名：按登记回路把同试验号的多路仪表核对为一次完整试验。 */
export const reconcileRun=buildLoop;
