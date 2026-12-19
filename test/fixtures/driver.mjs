import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { respond } from '../../examples/local-demo/driver.mjs';

let input=''; process.stdin.setEncoding('utf8'); for await(const chunk of process.stdin) input+=chunk;
const request=JSON.parse(input), mode=process.argv[2] ?? 'set';
const file=path.join(request.workspace,'unique.mjs');
async function main() {
  if(mode==='bad-json') { console.log('not JSON'); return; }
  // First attempt answers with prose before the JSON (as the pi-driver reports it: invalid_reply);
  // the resubmitted attempt (request.retry present) answers correctly on the same workspace.
  if(['prose-then-json','provider-error-then-ok','provider-error-twice'].includes(mode) && request.role==='implement') {
    const code=mode==='prose-then-json' ? 'invalid_reply' : 'provider_error';
    if(!request.retry || mode==='provider-error-twice') { await writeFile(file,'export function unique(values) { return [...new Set(values)]; }\n'); console.log(JSON.stringify({status:'blocked',code,reason:code==='invalid_reply' ? "Model response is not a JSON object: Unexpected token 'T'" : 'Model/provider error: The model failed mid-stream.'})); process.exitCode=1; return; }
    console.log(JSON.stringify({status:'completed',summary:'resubmitted: '+request.retry.reason})); return;
  }
  // Timeout fixtures: the first attempt times out (idle or overall) after writing work; the retry completes.
  if(['idle-then-continue','job-timeout-then-ok'].includes(mode) && request.role==='implement') {
    if(!request.retry) {
      await writeFile(file,'export function unique(values) { return [...new Set(values)]; }\n');
      if(mode==='idle-then-continue') { const sessions=path.join(request.artifacts,'sessions'); await mkdir(sessions,{recursive:true}); await writeFile(path.join(sessions,'s.jsonl'),JSON.stringify({type:'session'})+'\n'); }
      const code=mode==='idle-then-continue' ? 'idle_timeout' : 'job_timeout';
      console.log(JSON.stringify({status:'blocked',code,reason:code==='idle_timeout' ? 'No Pi activity for 600000ms' : 'Pi job exceeded 900000ms'})); process.exitCode=1; return;
    }
    console.log(JSON.stringify({status:'completed',summary:'continued'})); return;
  }
  // As the pi-driver reports an implement run that completed although a tool call was denied.
  if(mode==='permission-block' && request.role==='implement') { console.log(JSON.stringify({...await respond(request,'set'),permissionBlocks:[{tool:'bash',detail:'needs_authorization: fixture denial'}]})); return; }
  if(mode==='blocked') { console.log(JSON.stringify({status:'blocked',reason:'needs_authorization: fixture denial'})); return; }
  if(request.role==='implement' && ['wrong','double','triple','keep','tamper-check'].includes(mode)) {
    await new Promise(r=>setTimeout(r,120));
    if(mode==='tamper-check') await writeFile(process.argv[3],'// tampered checker\n');
    else if(mode==='wrong') await writeFile(file,'export function unique() { return []; }\n');
    else if(mode!=='keep') await writeFile(file,`export function unique(values) { ${'values.slice();'.repeat(mode==='double'?1:2)} return [...new Set(values)]; }\n`);
    console.log(JSON.stringify({status:'completed'})); return;
  }
  // Verification-layer fixtures: a worker that leaves a Pi-style session transcript.
  if(request.role==='implement' && ['transcript-ok','transcript-lie','external-dep'].includes(mode)) {
    const reply=await respond(request,'set');
    if(mode==='external-dep') { await writeFile(path.join(request.workspace,'helper.mjs'),"import _ from 'lodash';\nexport const h=_;\n"); console.log(JSON.stringify(reply)); return; }
    const ok=mode==='transcript-ok';
    await writeFile(path.join(request.workspace,'self.test.mjs'),`import test from 'node:test'; import assert from 'node:assert/strict'; import { unique } from './unique.mjs';\ntest('unique', () => assert.deepEqual(unique([2,1,2]), ${ok ? '[2,1]' : '[1,2]'}));\n`);
    const sessions=path.join(request.artifacts,'sessions','fixture'); await mkdir(sessions,{recursive:true});
    const lines=[
      {type:'message',message:{role:'assistant',content:[{type:'toolCall',id:'c1',name:'bash',arguments:{command:'node --test self.test.mjs'}}]}},
      {type:'message',message:{role:'toolResult',toolCallId:'c1',isError:false,content:[{type:'text',text:'pass 1'}]}},
      {type:'message',message:{role:'assistant',content:[{type:'text',text:'done'}]}},
    ];
    await writeFile(path.join(sessions,'session.jsonl'),lines.map(l=>JSON.stringify(l)).join('\n')+'\n');
    console.log(JSON.stringify({...reply,commandsRun:[{command:'node --test self.test.mjs',result:'passed'}]})); return;
  }
  if(request.role==='integrate' && mode==='merge-good') {
    await writeFile(file,'export function unique(values) { return [...new Set(values)]; }\n');
    console.log(JSON.stringify({status:'completed'})); return;
  }
  if(request.role==='integrate' && mode==='merge-bad') {
    await writeFile(file,'export function unique() { return []; }\n');
    console.log(JSON.stringify({status:'completed'})); return;
  }
  if(request.role==='integrate' && mode==='lie-no-change') {
    await writeFile(file,'export function unique() { return []; }\n');
    console.log(JSON.stringify({status:'completed',noChange:true})); return;
  }
  if(request.role==='evolve') {
    const proposal={...structuredClone(request.spec),version:request.spec.version+1,parentDigest:request.specDigest};
    if(mode==='evolve-core') proposal.core.intent='Do a different task';
    proposal.details=[{id:'fresh-output',text:'Return a newly allocated array, including when the input already has unique elements.'}];
    console.log(JSON.stringify({status:'completed',proposal})); return;
  }
  if(request.role==='review-spec') {
    console.log(JSON.stringify({status:'completed',currentSpecDigest:request.currentSpecDigest,proposedSpecDigest:request.proposedSpecDigest,verdict:mode==='reject-spec'?'fail':'pass',corePreserved:true,criteriaWeakened:false,unjustifiedConstraints:false,reason:mode==='reject-spec'?'Fixture rejects the proposed requirement':'Additional fresh-output requirement is within core and executable'})); return;
  }
  const reply=await respond(request,mode);
  if(request.role==='evaluate') {
    const source=await readFile(file,'utf8');
    if(mode==='unknown-candidate' && !source.includes('repeatedly scans')) {
      reply.verdict='unknown'; for(const f of reply.findings) {f.status='unknown'; f.reason='Fixture: insufficient evidence'; f.evidence=[];}
    }
    if(mode==='unknown-all') {reply.verdict='unknown'; for(const f of reply.findings) {f.status='unknown';f.evidence=[];}}
    if(mode==='stale-review') reply.specDigest='0'.repeat(64);
    if(mode==='missing-evidence') for(const f of reply.findings) f.evidence=['absent.mjs'];
    if(mode==='mutate-review') await writeFile(file,'// evaluator may not mutate the artifact\n');
    if(mode==='unsupported-pass') {reply.verdict='pass'; reply.findings[0].status='unknown';}
    if(mode==='missing-finding') reply.findings.pop();
    if(mode==='observe') { reply.findings[0].evidence=['unique.mjs:1']; reply.observations=[{file:'unique.mjs',line:1,severity:'likely',note:'Set iteration order relied upon; fine for integers'},{file:'unique.mjs',severity:'certain',note:'no input validation'}]; }
    // Candidate artifacts only (the baseline source says 'repeatedly scans'): an unknown baseline would block the run by design.
    if(mode==='uncovered-check' && !source.includes('repeatedly scans')) { const f=reply.findings.find(x=>x.requirementId==='constraint-1'); f.evidence=['check:behavior-work']; }
    if(mode==='uncovered-check-with-file' && !source.includes('repeatedly scans')) { const f=reply.findings.find(x=>x.requirementId==='constraint-1'); f.evidence=['unique.mjs','check:behavior-work']; }
    if(mode==='observation-outside') reply.observations=[{file:'behavior-work-0.stdout',severity:'possible',note:'check output mentions a slow path'},{file:'unique.mjs',line:1,severity:'likely',note:'fine'}];
    if(mode==='bad-observation-line') reply.observations=[{file:'unique.mjs',line:9999,severity:'possible',note:'out of range'}];
    if(mode==='bad-evidence-line') reply.findings[0].evidence=['unique.mjs:9999'];
    const fresh=reply.findings.find(f=>f.requirementId==='fresh-output');
    if(fresh) {
      const {unique}=await import(pathToFileURL(file)); const values=[1,2];
      const ok=unique(values)!==values; fresh.status=ok?'pass':'fail'; fresh.reason='Independent reference-identity assertion';
      if(!ok) reply.verdict='fail';
    }
  }
  console.log(JSON.stringify(reply));
}
main().catch(error=>{console.log(JSON.stringify({status:'blocked',reason:error.message}));process.exitCode=1;});
