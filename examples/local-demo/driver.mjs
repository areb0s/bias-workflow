import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function respond(request,variant='set') {
  if(request.role==='implement') {
    // Deterministic stand-ins for models; the engine still launches real parallel processes.
    await new Promise(resolve=>setTimeout(resolve,120));
    const code=variant==='map'
      ? 'export function unique(values) { const seen=new Map(); const out=[]; for(const value of values) { if(!seen.has(value)) { seen.set(value,true); out.push(value); } } return out; }\n'
      : 'export function unique(values) { return [...new Set(values)]; }\n';
    await writeFile(path.join(request.workspace,'unique.mjs'),code);
    return {status:'completed',summary:'Deterministic '+variant+' candidate; not an LLM experiment'};
  }
  if(request.role==='evaluate') {
    const source=await readFile(path.join(request.workspace,'unique.mjs'),'utf8');
    const {unique}=await import(pathToFileURL(path.join(request.workspace,'unique.mjs')));
    let valid=false;
    try { valid=source.includes('unique') && JSON.stringify(unique([2,1,2]))==='[2,1]' && request.measurements.checks.every(c=>c.passed); } catch {}
    return {status:'completed',specDigest:request.specDigest,snapshotDigest:request.snapshotDigest,verdict:valid?'pass':'fail',findings:request.requirements.map(r=>({requirementId:r.id,status:valid?'pass':'fail',reason:valid?'Independent small case and trusted check agree':'Observed behavior violates the requested output',evidence:['unique.mjs']}))};
  }
  if(request.role==='integrate' || request.role==='evolve') return {status:'completed',noChange:true};
  return {status:'blocked',reason:'Demo does not author or approve specification evolution'};
}
if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  let input=''; process.stdin.setEncoding('utf8'); for await(const chunk of process.stdin) input+=chunk;
  try { console.log(JSON.stringify(await respond(JSON.parse(input),process.argv[2]))); }
  catch(error) { console.log(JSON.stringify({status:'blocked',reason:error.message})); process.exitCode=1; }
}
