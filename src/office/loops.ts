import {digest} from "../tape/lines.js";
import {compare,hex,key,label,list,object,unique} from "../tape/fields.js";
import {type Ingested} from "./intake.js";
import {type LoopView} from "../lab/loop.js";
import {check} from "../tape/lines.js";

export interface LoopSummaryRow {
  run:string;
  circuit:string|null;
  bench:string;
  specimen:string;
  protocol:string;
  started:number;
  seq:number;
  status:LoopView["status"];
  state:LoopView["state"];
  mwms:number|null;
  affectedPhases:string[];
  channels:Array<{meter:string;role:string;received:boolean;state:LoopView["state"]|null}>;
  missing:Array<{meter:string;role:string}>;
  phases:Array<{phase:string;covered:number;required:number;mwms:number;cap:number;
    totalMwms:number;branchFillMwms:number;deviations:number;affected:boolean}>;
  findings:Array<{code:string;tick:number|null;message:string}>;
}

function summarize(view:LoopView):LoopSummaryRow{
  return {
    run:view.run,circuit:view.circuitId,bench:view.bench,specimen:view.specimen,
    protocol:view.protocol,started:view.started,seq:view.seq,status:view.status,state:view.state,
    mwms:view.mwms,affectedPhases:view.affectedPhases,
    channels:view.channels.map(channel=>({meter:channel.meter,role:channel.role,
      received:channel.received,state:channel.state})),
    missing:view.missing,
    phases:view.phases.map(phase=>({phase:phase.id,covered:phase.covered,required:phase.required,
      mwms:phase.mwms,cap:phase.cap,totalMwms:phase.totalMwms,branchFillMwms:phase.branchFillMwms,
      deviations:phase.deviations.length,affected:phase.affected})),
    findings:view.findings.map(note=>({code:note.code,tick:note.tick,message:note.message}))
  };
}

export function loopList(input:Ingested){
  const views=input.ledger.views().sort((a,b)=>compare(a.run,b.run));
  return {lab:input.ledger.registry.lab,registry:input.ledger.registry.fingerprint,
    input:{bytes:input.bytes,sha256:input.sha256,error:input.error},
    received:input.ledger.history().length,
    runs:views.map(summarize)};
}

export function loopDetail(input:Ingested,run:string):LoopView{
  return input.ledger.runView(run);
}

/** 常用别名：回路清单与单回路核对。 */
export const loopReport=loopList;
export const loopReview=loopDetail;
export function reconcileLoops(input:Ingested){return loopList(input);}
export function loopStatus(input:Ingested,run:string){return loopDetail(input,run);}

export interface LoopConfirmationRequest {
  run:string;
  officer:string;
  phases:string[];
  note:string|null;
}

/** 值班员确认请求：指明试验号、值班员以及确认受偏差影响的阶段。 */
export function loopRequest(raw:unknown):LoopConfirmationRequest{
  check(raw!==null&&typeof raw==="object"&&!Array.isArray(raw),"object",0,"回路确认请求须是对象");
  const row=raw as Record<string,unknown>;
  for(const field of ["run","officer","phases"]) check(Object.hasOwn(row,field),"fields",0,"确认请求字段与约定不符");
  const allowed=new Set(["run","officer","phases","note","comment","reason"]);
  check(Object.keys(row).every(field=>allowed.has(field)),"fields",0,"确认请求含未约定字段");
  const run=key(row.run);
  const officer=label(row.officer,0,64);
  const phases=unique(list(row.phases,32).map(value=>key(value)),value=>value,"loop_confirm_phase")
    .keys();
  const phaseList=[...phases].sort(compare);
  check(phaseList.length>0,"loop_confirm_empty",0,"值班员至少确认一个受影响阶段");
  const noteRaw=row.note??row.comment??row.reason;
  const note=noteRaw===undefined||noteRaw===null?null:label(noteRaw,0,200);
  return {run,officer,phases:phaseList,note};
}

interface ConfirmationEvidence {
  phase:string;
  from:number;
  to:number;
  totalMw:number;
  branchMw:number;
  deltaMw:number;
  limitMw:number;
  totalSource:LoopView["phases"][number]["deviations"][number]["totalSource"];
  branchSources:LoopView["phases"][number]["deviations"][number]["branchSources"];
}

export interface LoopConfirmationReceipt {
  schema:"loop-confirmation/1";
  lab:string;
  registry:string;
  input:string;
  run:string;
  officer:string;
  phases:string[];
  note:string|null;
  affected:string[];
  evidence:ConfirmationEvidence[];
  digest:string;
}

export function closeLoopConfirmation(input:Ingested,request:LoopConfirmationRequest):LoopConfirmationReceipt{
  check(!input.error,"input_partial",input.parsed,"残缺的来件不能出具回路确认回执");
  const view=input.ledger.runView(request.run);
  check(view.circuitId!==null,"loop_circuit",0,"该试验没有登记的回路关系");
  check(view.status==="deviation","loop_deviation",0,
    "仅当总表与全部分路都可信、且偏差无法按登记关系解释时才需要值班员确认影响阶段");
  for(const phase of request.phases){
    check(view.affectedPhases.includes(phase),"loop_confirm_phase",0,
      `确认阶段 ${phase} 不在本次偏差影响阶段 ${view.affectedPhases.join("、")} 内`);
  }
  const evidence:ConfirmationEvidence[]=view.phases.flatMap(phase=>
    phase.deviations.filter(deviation=>request.phases.includes(phase.id))
      .map(deviation=>({phase:phase.id,from:deviation.from,to:deviation.to,totalMw:deviation.totalMw,
        branchMw:deviation.branchMw,deltaMw:deviation.deltaMw,limitMw:deviation.limitMw,
        totalSource:deviation.totalSource,branchSources:deviation.branchSources})));
  check(evidence.length>0,"loop_confirm_evidence",0,"已确认阶段缺少可保留的偏差原始来源");
  const signed={schema:"loop-confirmation/1" as const,lab:input.ledger.registry.lab,
    registry:input.ledger.registry.fingerprint,input:input.sha256,run:request.run,officer:request.officer,
    phases:request.phases,note:request.note,affected:view.affectedPhases,evidence};
  return {...signed,digest:digest(JSON.stringify(signed))};
}

export function verifyLoopConfirmation(input:Ingested,request:LoopConfirmationRequest,raw:unknown){
  const row=object(raw,["schema","lab","registry","input","run","officer","phases","note","affected","evidence","digest"]);
  const official=closeLoopConfirmation(input,request);
  check(row.digest===hex(row.digest)&&JSON.stringify(official)===JSON.stringify(row),
    "loop_proof",0,"回路确认回执不能由当时的登记和原件复算");
  return {verified:true,run:request.run,phases:request.phases,digest:official.digest};
}
