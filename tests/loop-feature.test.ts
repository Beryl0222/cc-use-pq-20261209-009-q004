import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {Registry} from "../src/lab/registry.js";
import {Ledger} from "../src/lab/ledger.js";
import {LineReader} from "../src/tape/lines.js";
import {Batches,encode} from "../src/tape/transactions.js";
import {ingest} from "../src/office/intake.js";
import {loopList,loopDetail,loopRequest,closeLoopConfirmation,verifyLoopConfirmation} from "../src/office/loops.js";
import {publish,verify,segment} from "../src/office/reports.js";
import {queue} from "../src/office/compare.js";
import {evidence} from "../src/office/evidence.js";
import {configuration,full} from "./fixture.js";

const runCli=promisify(execFile);
const cliPath=join(import.meta.dirname,"..","src","cli.js");

function loopConfiguration(extra:Record<string,unknown>={}):Record<string,unknown>{
  const base:Record<string,unknown>={
    lab:"LoopLab",
    protocols:[{id:"Standard",phases:[
      {id:"Warm",from:0,to:4000,minMc:15000,maxMc:30000,maxMwms:10_000_000},
      {id:"Steady",from:4000,to:8000,minMc:18000,maxMc:26000,maxMwms:10_000_000}
    ],maxGap:3000,cap:30_000_000,minimumPoints:4}],
    meters:[
      {id:"MeterTotal",stations:["BenchA"],capacityMw:20_000,ppm:1_000_000,biasMw:0,validFrom:0,validUntil:100_000},
      {id:"MeterHeat",stations:["BenchA"],capacityMw:20_000,ppm:1_000_000,biasMw:0,validFrom:0,validUntil:100_000},
      {id:"MeterPump",stations:["BenchA"],capacityMw:20_000,ppm:1_000_000,biasMw:0,validFrom:0,validUntil:100_000},
      {id:"MeterForeign",stations:["BenchB"],capacityMw:20_000,ppm:1_000_000,biasMw:0,validFrom:0,validUntil:100_000}
    ],
    samples:[{id:"HeaterLoop",family:"Heating",label:"带加热循环样机",protocols:["Standard"]}],
    benches:[{id:"BenchA",label:"甲试验台",protocols:["Standard"]},
      {id:"BenchB",label:"乙试验台",protocols:["Standard"]}],
    circuits:[{id:"CircuitLoop",bench:"BenchA",protocol:"Standard",root:"MeterTotal",
      branches:[{meter:"MeterHeat",role:"heat",label:"加热支路"},{meter:"MeterPump",role:"pump",label:"循环支路"}],
      toleranceMw:0,tolerancePpm:0}]
  };
  return {...base,...extra};
}

type Row=[number,number,number?];
const rows=(list:Row[])=>list.map(([tick,mw,mc=21000])=>({tick,mw,mc}));
const grid=(mw:number,ticks=[0,2000,4000,6000,8000]):Row[]=>ticks.map(tick=>[tick,mw]);

function channel(meter:string,points:ReturnType<typeof rows>,overrides:Record<string,unknown>={}){
  return encode({run:"Loop1",bench:"BenchA",specimen:"HeaterLoop",protocol:"Standard",meter,
    started:1000,seq:1,...overrides},points,[],overrides.state==="void"?"void":"close");
}

/** 场景一：总表在 Steady 阶段失去整段相邻可承认跨度，加热/循环分表全程在档。 */
function gapFillLog(){
  const total=channel("MeterTotal",rows([[0,500],[2000,500],[4000,500],[8000,500]]));
  const heat=channel("MeterHeat",rows(grid(300)));
  const pump=channel("MeterPump",rows(grid(200)));
  return Buffer.concat([total,heat,pump]);
}

/** 场景二：总表与全部分路可信，但 Steady 存在未登记负载（总表比合计多 100 mW）。 */
function deviationLog(){
  const total=channel("MeterTotal",rows([[0,500],[2000,500],[4000,700],[6000,700],[8000,700]]));
  const heat=channel("MeterHeat",rows([[0,300],[2000,300],[4000,400],[6000,400],[8000,400]]));
  const pump=channel("MeterPump",rows(grid(200)));
  return Buffer.concat([total,heat,pump]);
}

/** 场景三：总表完整，循环分表材料根本未到达。 */
function missingBranchLog(){
  const total=channel("MeterTotal",rows(grid(500)));
  const heat=channel("MeterHeat",rows(grid(300)));
  return Buffer.concat([total,heat]);
}

/** 场景四：总表缺口与某分路覆盖空洞同时出现，无法按同一时段补齐。 */
function impossibleFillLog(){
  const total=channel("MeterTotal",rows([[0,500],[2000,500],[4000,500],[8000,500]]));
  const heat=channel("MeterHeat",rows(grid(300)));
  const pump=channel("MeterPump",rows([[0,200],[2000,200],[4000,200],[6000,20_000],[8000,200]]));
  return Buffer.concat([total,heat,pump]);
}

async function withRoot(body:(root:string)=>Promise<void>){
  const root=await mkdtemp(join(tmpdir(),"loop-test-"));
  try{await body(root);}finally{await rm(root,{recursive:true,force:true});}
}

async function ingestLog(root:string,name:string,data:Buffer,config=loopConfiguration(),chunk=8192){
  const configPath=join(root,"registry.json");
  const logPath=join(root,name);
  await writeFile(configPath,JSON.stringify(config));
  await writeFile(logPath,data);
  const input=await ingest(logPath,new Registry(config),chunk,true);
  return {input,configPath,logPath,config};
}

function feed(ledger:Ledger,data:Buffer){
  const reader=new LineReader();
  const batches=new Batches(packet=>ledger.submit(packet));
  reader.push(data,line=>batches.push(line));
  reader.finish();
  batches.finish(reader.position);
}

test("回路按登记关系合并为一次试验：分路补总表缺口且每区间只计一次",async()=>{
  await withRoot(async root=>{
    const {input,configPath,logPath}=await ingestLog(root,"gap.log",gapFillLog());
    assert.equal(input.error,null);
    const view=loopDetail(input,"Loop1");
    assert.equal(view.circuitId,"CircuitLoop");
    assert.equal(view.status,"filled");
    assert.equal(view.state,"eligible");
    assert.equal(view.mwms,4_000_000);
    assert.deepEqual(view.phases.map(p=>[p.id,p.mwms,p.totalMwms,p.branchFillMwms,p.covered]),
      [["Warm",2_000_000,2_000_000,0,4000],["Steady",2_000_000,0,2_000_000,4000]]);
    assert.deepEqual(view.affectedPhases,[]);
    // 每个分段电量之和等于阶段电量；总表段与分路补齐段互不重叠计数。
    for(const phase of view.phases){
      assert.equal(phase.segments.reduce((n,s)=>n+s.energyMwms,0),phase.mwms);
      assert.equal(phase.segments.reduce((n,s)=>n+s.to-s.from,0),phase.covered);
    }
    assert.deepEqual(view.phases[0].segments.map(s=>s.basis),["total","total"]);
    assert.deepEqual(view.phases[1].segments.map(s=>s.basis),["branches","branches"]);
    assert.ok(view.phases[0].segments.every(s=>s.deltaMw===0&&!s.deviation));
    // 整机各阶段耗能可由既有 segment 复算，且全程完整。
    const result=input.ledger.result("Loop1");
    const whole=segment(result,0,8000);
    assert.equal(whole.energy,4_000_000);
    assert.equal(whole.complete,true);
    assert.equal(segment(result,4000,8000).energy,2_000_000);
    // 正式报告只把回路当作一个试验行签发并可复算。
    const report=publish(input,{family:null,protocol:null,label:"回路正式报告"});
    assert.equal(report.rows.length,1);
    assert.equal(report.rows[0].run,"Loop1");
    assert.equal(report.rows[0].state,"eligible");
    assert.equal(report.rows[0].mwms,4_000_000);
    assert.equal((await verify(input,report)).verified,true);
    // CLI 逐字节分块与整块结果一致。
    const cmd=async(chunk:number,name:string,extra:string[]=[])=>{
      const child=await runCli(process.execPath,[cliPath,name,"--registry",configPath,"--input",logPath,
        "--chunk",String(chunk),...extra]);
      return JSON.parse(child.stdout);
    };
    const small=await cmd(1,"loop",["--run","Loop1"]);
    const large=await cmd(8192,"loop",["--run","Loop1"]);
    assert.deepEqual(small,large);
    assert.equal(small.status,"filled");
    const listSmall=await cmd(1,"loops");
    const listLarge=await cmd(8192,"loops");
    assert.deepEqual(listSmall,listLarge);
    assert.equal(listSmall.runs.length,1);
    assert.equal(listSmall.runs[0].channels.length,3);
    const circuits=await cmd(1,"circuits");
    assert.equal(circuits.circuits[0].id,"CircuitLoop");
  });
});

test("可信总表与全部分路出现登记关系外偏差：保留来源并生成值班员确认回执",async()=>{
  await withRoot(async root=>{
    const {input,configPath,logPath}=await ingestLog(root,"deviation.log",deviationLog());
    const view=loopDetail(input,"Loop1");
    assert.equal(view.status,"deviation");
    assert.equal(view.state,"needs_review");
    assert.deepEqual(view.affectedPhases,["Steady"]);
    // 整机耗能仍以真实入口总表为准（含未登记负载），不把分路相加重复计入。
    assert.equal(view.mwms,4_800_000);
    const steady=view.phases.find(p=>p.id==="Steady")!;
    assert.equal(steady.deviations.length,2);
    assert.ok(steady.deviations.every(d=>d.deltaMw===100&&d.limitMw===0));
    assert.equal(steady.maxAbsDeltaMw,100);
    const first=steady.deviations[0]!;
    assert.equal(first.totalMw,700);
    assert.equal(first.branchMw,600);
    assert.equal(first.branchSources.length,2);
    // 真实来源可按原始字节证明链读出对应 P 行。
    const bytes=await evidence(logPath,input,[first.totalSource,...first.branchSources]);
    assert.equal(bytes.length,3);
    const bodies=bytes.map(item=>item.body);
    assert.ok(bodies.includes("P\t4000\t700\t21000"));
    assert.ok(bodies.includes("P\t4000\t400\t21000"));
    assert.ok(bodies.includes("P\t4000\t200\t21000"));
    // 待复核进入队列，正式签发被阻止。
    assert.ok(queue(input).some(item=>item.code==="loop_deviation"&&item.runs.includes("Loop1")));
    assert.throws(()=>publish(input,{family:null,protocol:null,label:"x"}),{code:"review_pending"});
    // 值班员确认影响阶段并签发可复算回执。
    const request=loopRequest({run:"Loop1",officer:"值班员林",phases:["Steady"],note:"确认加热支路有未登记负载"});
    const receipt=closeLoopConfirmation(input,request);
    assert.equal(receipt.schema,"loop-confirmation/1");
    assert.deepEqual(receipt.phases,["Steady"]);
    assert.equal(receipt.evidence.length,2);
    assert.equal((verifyLoopConfirmation(input,request,receipt)).verified,true);
    assert.throws(()=>closeLoopConfirmation(input,loopRequest({run:"Loop1",officer:"甲",phases:["Warm"]})),
      {code:"loop_confirm_phase"});
    assert.throws(()=>verifyLoopConfirmation(input,request,{...receipt,officer:"改了"}),{code:"loop_proof"});
    // CLI 确认与复算链路。
    const requestPath=join(root,"confirm.json");
    const receiptPath=join(root,"receipt.json");
    await writeFile(requestPath,JSON.stringify({run:"Loop1",officer:"值班员林",phases:["Steady"]}));
    const confirmed=await runCli(process.execPath,[cliPath,"loop-confirm","--registry",configPath,
      "--input",logPath,"--request",requestPath,"--output",receiptPath]);
    const confirmedJson=JSON.parse(confirmed.stdout);
    assert.equal(confirmedJson.run,"Loop1");
    const checked=await runCli(process.execPath,[cliPath,"loop-verify","--registry",configPath,
      "--input",logPath,"--request",requestPath,"--report",receiptPath]);
    assert.equal(JSON.parse(checked.stdout).verified,true);
    const testOut=await runCli(process.execPath,[cliPath,"test","--registry",configPath,"--input",logPath,
      "--run","Loop1"]);
    const trial=JSON.parse(testOut.stdout);
    assert.equal(trial.loop.status,"deviation");
    assert.equal(trial.mwms,4_800_000);
  });
});

test("总表完整而分表缺失：不得把缺失支路猜成零，回路材料不齐不能签发",async()=>{
  await withRoot(async root=>{
    const {input}=await ingestLog(root,"missing.log",missingBranchLog());
    const view=loopDetail(input,"Loop1");
    assert.equal(view.status,"incomplete");
    assert.equal(view.state,"needs_review");
    assert.deepEqual(view.missing,[{meter:"MeterPump",role:"pump"}]);
    const pump=view.channels.find(c=>c.meter==="MeterPump")!;
    assert.equal(pump.received,false);
    assert.equal(pump.state,null);
    // 总表完整时整机电量仍可按总表复算为 4,000,000；所有分段都采用 total 依据。
    assert.equal(view.mwms,4_000_000);
    for(const phase of view.phases){
      assert.ok(phase.segments.every(s=>s.basis==="total"));
      assert.ok(phase.segments.every(s=>s.missing.some(m=>m.meter==="MeterPump")));
      assert.ok(phase.segments.every(s=>s.branches.every(b=>b.meter!=="MeterPump")));
    }
    assert.ok(view.findings.some(n=>n.code==="loop_incomplete"&&n.message.includes("MeterPump")));
    assert.throws(()=>publish(input,{family:null,protocol:null,label:"x"}),{code:"review_pending"});
    // 没有偏差阶段时不能办理偏差确认。
    assert.throws(()=>closeLoopConfirmation(input,loopRequest({run:"Loop1",officer:"甲",phases:["Warm"]})),
      {code:"loop_deviation"});
  });
});

test("总表缺口且所需支路不能同期覆盖：保留缺口并判待复核",async()=>{
  await withRoot(async root=>{
    const {input}=await ingestLog(root,"impossible.log",impossibleFillLog());
    const view=loopDetail(input,"Loop1");
    assert.equal(view.state,"needs_review");
    assert.ok(view.findings.some(n=>n.code==="loop_coverage"));
    assert.ok(view.findings.some(n=>n.code==="sensor_range"));
    const warm=view.phases.find(p=>p.id==="Warm")!;
    const steady=view.phases.find(p=>p.id==="Steady")!;
    assert.equal(warm.covered,4000);
    assert.equal(warm.mwms,2_000_000);
    assert.equal(steady.covered,0);
    assert.equal(steady.mwms,0);
    const result=input.ledger.result("Loop1");
    const gaps=result.phases[1]?.intervals??[];
    assert.equal(gaps.length,0);
    assert.equal(view.mwms,2_000_000);
    // 存在仪表故障与覆盖缺口时不属于“全部可信但关系外偏差”，不能走偏差确认。
    assert.notEqual(view.status,"deviation");
    assert.throws(()=>closeLoopConfirmation(input,loopRequest({run:"Loop1",officer:"甲",phases:["Warm"]})),
      {code:"loop_deviation"});
  });
});

test("回路材料分段到达时台账逐段收齐，重复分路不重复累计",async()=>{
  const ledger=new Ledger(new Registry(loopConfiguration()));
  const log=gapFillLog();
  const cut=log.indexOf(Buffer.from("R\tLoop1\tBenchA\tHeaterLoop\tStandard\tMeterPump"));
  assert.ok(cut>0);
  feed(ledger,log.subarray(0,cut));
  // 切到第三路之前：已收 total+heat 两路，登记回路尚缺 pump。
  let view=ledger.runView("Loop1");
  assert.equal(view.status,"incomplete");
  assert.deepEqual(view.missing.map(m=>m.meter),["MeterPump"]);
  feed(ledger,channel("MeterPump",rows(grid(200))));
  view=ledger.runView("Loop1");
  assert.equal(view.status,"filled");
  assert.equal(view.state,"eligible");
  assert.equal(ledger.results().length,1);
  assert.equal(ledger.result("Loop1").mwms,4_000_000);
  // 重发总表同语义来件只登记重复收件，不改变结果。
  const before=ledger.history().length;
  feed(ledger,channel("MeterTotal",rows([[0,500],[2000,500],[4000,500],[8000,500]])));
  assert.equal(ledger.history().length,before+1);
  assert.equal(ledger.history().at(-1)!.status,"duplicate");
  assert.equal(ledger.results().length,1);
  assert.equal(ledger.result("Loop1").mwms,4_000_000);
});

test("回路登记校验未知仪表、跨台引用和同台仪表重复接线",()=>{
  const unknownRoot=loopConfiguration({circuits:[{
    id:"Bad",bench:"BenchA",root:"Ghost",branches:[]}]});
  assert.throws(()=>new Registry(unknownRoot),{code:"circuit_meter"});
  const foreignBranch=loopConfiguration({circuits:[{
    id:"Bad",bench:"BenchA",root:"MeterTotal",
    branches:[{meter:"MeterForeign",role:"pump"}]}]});
  assert.throws(()=>new Registry(foreignBranch),{code:"circuit_station"});
  const shared=loopConfiguration() as Record<string,any>;
  shared.meters.push({id:"MeterExtra",stations:["BenchA"],capacityMw:10_000,ppm:1_000_000,biasMw:0,
    validFrom:0,validUntil:100_000});
  shared.circuits=[
    shared.circuits[0],
    {id:"CircuitTwo",bench:"BenchA",root:"MeterExtra",
      branches:[{meter:"MeterHeat",role:"other"}]}
  ];
  assert.throws(()=>new Registry(shared),{code:"circuit_meter_shared"});
  // 兼容顶层 loops 登记键与字符串分路写法。
  const aliased=loopConfiguration() as Record<string,any>;
  delete aliased.circuits;
  aliased.loops=[{id:"LoopAlias",bench:"BenchA",root:"MeterTotal",branches:["MeterHeat","MeterPump"],
    toleranceMw:5}];
  const registry=new Registry(aliased);
  assert.equal(registry.roster().circuits[0]?.id,"LoopAlias");
  assert.equal(registry.roster().circuits[0]?.toleranceMw,5);
  // 角色允许使用“加热/循环”等短文字，仪表与回路编号仍须是登记编号。
  const chineseRoles=loopConfiguration({circuits:[{
    id:"LoopCn",bench:"BenchA",root:"MeterTotal",
    branches:[{meter:"MeterHeat",role:"加热"},{meter:"MeterPump",role:"循环"}]
  }]});
  const cn=new Registry(chineseRoles);
  assert.deepEqual(cn.roster().circuits[0]?.branches.map(b=>b.role),["加热","循环"]);
});

test("各路采样刻度不一致时仍按同一时段分段核对，电量精确复算",async()=>{
  await withRoot(async root=>{
    const total=channel("MeterTotal",rows(grid(500)));
    const heat=channel("MeterHeat",rows([[0,300],[1000,300],[3000,300],[4000,300],[6000,300],[8000,300]]));
    const pump=channel("MeterPump",rows([[0,200],[2000,200],[4000,200],[5000,200],[7000,200],[8000,200]]));
    const {input}=await ingestLog(root,"misaligned.log",Buffer.concat([total,heat,pump]));
    const view=loopDetail(input,"Loop1");
    assert.equal(view.state,"eligible");
    assert.equal(view.status,"reconciled");
    assert.equal(view.mwms,4_000_000);
    const segments=view.phases.flatMap(p=>p.segments);
    assert.ok(segments.length>4,"应按全部端点切出更细的同期分段");
    assert.ok(segments.every(s=>s.basis==="total"));
    assert.ok(segments.every(s=>s.deltaMw===0&&!s.deviation));
    assert.equal(segments.reduce((n,s)=>n+s.to-s.from,0),8000);
    assert.equal(segments.reduce((n,s)=>n+s.energyMwms,0),4_000_000);
    // 分路自身电量与登记功率一致，且没有被重复计入整机。
    const channels=input.ledger.channelsOf("Loop1");
    const heatResult=channels.find(r=>r.header.meter==="MeterHeat")!;
    const pumpResult=channels.find(r=>r.header.meter==="MeterPump")!;
    assert.equal(heatResult.mwms,300*8000);
    assert.equal(pumpResult.mwms,200*8000);
  });
});

test("无回路登记的旧来件仍按单表试验办理，loops 视图为 single",async()=>{
  await withRoot(async root=>{
    const configPath=join(root,"registry.json");
    const logPath=join(root,"full.log");
    await writeFile(configPath,JSON.stringify(configuration()));
    await writeFile(logPath,full());
    const input=await ingest(logPath,new Registry(configuration()),8192);
    const list=loopList(input);
    assert.equal(list.runs.length,3);
    assert.deepEqual(list.runs.map(r=>r.status),["single","single","single"]);
    assert.equal(list.runs[0].circuit,null);
    assert.equal(input.ledger.registry.roster().circuits.length,0);
    const report=publish(input,{family:null,protocol:null,label:"旧流程报告"});
    assert.equal(report.rows.length,3);
    assert.equal((await verify(input,report)).verified,true);
  });
});
