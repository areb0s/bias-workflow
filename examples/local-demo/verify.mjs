import { pathToFileURL } from 'node:url';
import path from 'node:path';
let input=''; process.stdin.setEncoding('utf8'); for await(const chunk of process.stdin) input+=chunk;
const request=JSON.parse(input);
const { unique }=await import(pathToFileURL(path.join(request.workspace,'unique.mjs')));
const cases=[[],[1],[3,1,3,2,1],[-1,0,-1,2],[4,4,4]];
let passed=typeof unique==='function';
for(const values of cases) {
  const before=[...values];
  try { const got=unique(values); passed &&= JSON.stringify(got)===JSON.stringify([...new Set(before)]) && JSON.stringify(values)===JSON.stringify(before); }
  catch { passed=false; }
}
// Count reads in a host-owned Proxy, not a candidate-reported performance number.
// This is an algorithmic-work proxy, NOT latency or production throughput.
let arrayReads=0;
const values=Array.from({length:800},(_,i)=>i%127);
const proxy=new Proxy(values,{get(target,key,receiver){if(typeof key==='string' && /^[0-9]+$/.test(key)) arrayReads++; return Reflect.get(target,key,receiver);}});
try { const got=unique(proxy); passed &&= JSON.stringify(got)===JSON.stringify([...new Set(values)]); }
catch { passed=false; }
console.log(JSON.stringify({status:'completed',passed,metrics:{arrayReads}}));
