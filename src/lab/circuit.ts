import {check} from "../tape/lines.js";
import {key,label,list,number} from "../tape/fields.js";

/**
 * 登记的回路关系：一台入口总表（root）按登记关系同时测量各支路，
 * 每条支路对应一块分表并标明部件角色（如 heat 加热、pump 循环）。
 * 电量核对始终使用校准后的整数毫瓦；容差按每个同一时段的分段功率比较。
 */
export interface CircuitBranch {
  meter:string;
  role:string;
  label:string|null;
}

export interface Circuit {
  id:string;
  bench:string;
  protocol:string|null;
  root:string;
  branches:CircuitBranch[];
  toleranceMw:number;
  tolerancePpm:number;
}

export interface CircuitRefs {
  benches:Map<string,{protocols:string[]}>;
  meters:Map<string,{stations:string[]}>;
  protocols:Set<string>;
}

function alias(row:Record<string,unknown>,keys:string[]):unknown{
  for(const k of keys){
    if(Object.hasOwn(row,k)) return row[k];
  }
  return undefined;
}

function objectRow(raw:unknown,code="circuit"):Record<string,unknown>{
  check(raw!==null&&typeof raw==="object"&&!Array.isArray(raw),code,0,"回路登记项须是对象");
  return raw as Record<string,unknown>;
}

/** 角色通常是 heat/pump 这类登记编号；合成场景也允许直接使用“加热”“循环”等短角色文字。 */
function roleValue(raw:unknown,at:number):string{
  if(typeof raw==="string"&&/^[A-Za-z][a-zA-Z0-9_-]{0,47}$/u.test(raw)) return raw;
  return label(raw,at,40);
}

function branch(raw:unknown,circuitAt:number,refs:CircuitRefs,index:number):CircuitBranch{
  if(typeof raw==="string"){
    const meter=key(raw,circuitAt);
    check(refs.meters.has(meter),"circuit_meter",circuitAt,"回路分表引用未知仪表");
    return {meter,role:meter,label:null};
  }
  const row=objectRow(raw,"circuit_branch");
  const meterRaw=alias(row,["meter","meterId","id","device"]);
  const meter=key(meterRaw,circuitAt);
  const device=refs.meters.get(meter);
  check(device,"circuit_meter",circuitAt,"回路分表引用未知仪表");
  const roleRaw=alias(row,["role","part","kind","component","type"]);
  const role=roleRaw===undefined?meter:roleValue(roleRaw,circuitAt);
  const labelRaw=alias(row,["label","name","title"]);
  const branchLabel=labelRaw===undefined||labelRaw===null?null:label(labelRaw,circuitAt,40);
  check(index<32,"circuit_branch_limit",circuitAt,"单个回路的支路过多");
  return {meter,role,label:branchLabel};
}

export function parseCircuit(raw:unknown,refs:CircuitRefs):Circuit{
  const row=objectRow(raw,"circuit");
  const id=key(alias(row,["id","circuitId","code"]),0);
  const bench=key(alias(row,["bench","benchId","station"]),0);
  const benchRow=refs.benches.get(bench);
  check(benchRow,"circuit_bench",0,"回路登记引用未知试验台");
  const protocolRaw=alias(row,["protocol","protocolId"]);
  const protocol=protocolRaw===undefined||protocolRaw===null?null:key(protocolRaw,0);
  if(protocol!==null){
    check(refs.protocols.has(protocol),"circuit_protocol",0,"回路登记引用未知协议");
    check(benchRow.protocols.includes(protocol),"circuit_protocol",0,"回路协议未对该试验台开放");
  }
  const root=key(alias(row,["root","rootMeter","total","totalMeter","master","masterMeter",
    "main","mainMeter","inlet","inletMeter"]),0);
  const rootDevice=refs.meters.get(root);
  check(rootDevice,"circuit_meter",0,"回路总表引用未知仪表");
  check(rootDevice.stations.includes(bench),"circuit_station",0,"回路总表未登记在该试验台");
  const branchesRaw=alias(row,["branches","branchMeters","branchMeter","slaves","slaveMeters",
    "submeters","subMeters","parts","componentMeters","channels","links"]);
  const branches=list(branchesRaw??[],32).map((item,i)=>branch(item,0,refs,i));
  check(branches.length>=1,"circuit_branches",0,"回路至少登记一条分路");
  const meters=new Set<string>([root]);
  const roles=new Set<string>();
  for(const item of branches){
    check(!meters.has(item.meter),"circuit_meter_repeat",0,"同一回路内仪表不得重复");
    check(!roles.has(item.role),"circuit_role_repeat",0,"同一回路内部件角色不得重复");
    const device=refs.meters.get(item.meter)!;
    check(device.stations.includes(bench),"circuit_station",0,"回路分表未登记在该试验台");
    meters.add(item.meter);
    roles.add(item.role);
  }
  const toleranceMw=number(alias(row,["toleranceMw","tolerance","tolMw","deviationMw","limitMw"])??0,0,2_000_000);
  const tolerancePpm=number(alias(row,["tolerancePpm","ppmTolerance","toleranceRatioPpm"])??0,0,1_000_000);
  return {id,bench,protocol,root,branches,toleranceMw,tolerancePpm};
}

/** 回路登记可随登记文件分段补充；缺省为空清单，旧登记不受影响。 */
export function readCircuitList(registryRow:Record<string,unknown>,refs:CircuitRefs):Circuit[]{
  const raw=registryRow.circuits??registryRow.loops??registryRow.circuit;
  if(raw===undefined) return [];
  const items=Array.isArray(raw)?raw:[raw];
  return list(items,200).map(item=>parseCircuit(item,refs));
}

export function circuitMeterKeys(circuit:Circuit):string[]{
  return [circuit.root,...circuit.branches.map(b=>b.meter)];
}
