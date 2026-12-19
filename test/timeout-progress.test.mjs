import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { piArguments, jobLimits } from '../src/pi-driver.mjs';
import { RESUBMITTABLE_CODES } from '../src/process.mjs';
import { validateConfig } from '../src/contracts.mjs';
import { runWorkflow } from '../src/workflow.mjs';
import { readRunProgress, jobLine, progressLines, MAX_JOB_LINES } from '../src/progress-view.mjs';
import { setup } from './helpers.mjs';

const piDriver=fileURLToPath(new URL('../src/pi-driver.mjs',import.meta.url));
const fakePi=fileURLToPath(new URL('./fixtures/fake-pi.mjs',import.meta.url));
const template=JSON.parse(await readFile(new URL('../examples/local-demo/workflow.json',import.meta.url),'utf8'));
async function temp(prefix) {
  let scratch=process.env.TMPDIR || os.tmpdir();
  if(process.platform==='win32') scratch=scratch.replace(/^\/([a-z])\//i,'$1:/');
  return mkdtemp(path.join(scratch,prefix));
}
// Starts the driver; done resolves after exit with the reply and the final progress.json.
async function launch(model,limits) {
  const workspace=await temp('bias-tp-ws-'), artifacts=await temp('bias-tp-art-');
  const request={protocol:1,role:'implement',requestId:'0001',workspace,artifacts,candidate:'cand-a',...limits};
  const started=Date.now();
  const child=spawn(process.execPath,[piDriver,'--cli',fakePi,'--model',model],{stdio:['pipe','pipe','pipe']});
  let stdout='';
  child.stdout.setEncoding('utf8'); child.stdout.on('data',c=>{stdout+=c;});
  child.stderr.resume();
  child.stdin.end(JSON.stringify(request));
  const done=new Promise(resolve=>child.on('close',resolve)).then(async exitCode=>{
    const elapsed=Date.now()-started;
    const reply=JSON.parse(stdout.trim().split('\n').pop());
    const progress=JSON.parse(await readFile(path.join(artifacts,'progress.json'),'utf8'));
    return {exitCode,elapsed,reply,progress};
  });
  return {artifacts,done};
}
const drive=async(model,limits)=>(await launch(model,limits)).done;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function waitFor(file,ms=10000) {
  const until=Date.now()+ms;
  for(;;) {
    try { return JSON.parse(await readFile(file,'utf8')); } catch (error) { if(Date.now()>until) throw error; }
    await sleep(50);
  }
}

test('driver: the overall job limit stops a hanging Pi below the engine timeout and reports job_timeout',async()=>{
  const r=await drive('fake/tool-then-hang',{jobTimeoutMs:4000,jobIdleTimeoutMs:100000});
  assert.equal(r.exitCode,1); assert.equal(r.reply.status,'blocked'); assert.equal(r.reply.code,'job_timeout');
  assert.ok(r.elapsed>=1900 && r.elapsed<4000,`elapsed ${r.elapsed}`);
  assert.equal(r.progress.state,'job_timeout');
});
test('driver: no Pi event for the idle limit reports idle_timeout with progress of the last tool',async()=>{
  const r=await drive('fake/tool-then-hang',{jobTimeoutMs:60000,jobIdleTimeoutMs:500});
  assert.equal(r.exitCode,1); assert.equal(r.reply.code,'idle_timeout');
  assert.ok(r.elapsed<10000,`elapsed ${r.elapsed}`);
  const p=r.progress;
  assert.equal(p.state,'idle_timeout'); assert.equal(p.toolCalls,1); assert.equal(p.tool,'bash');
  assert.ok(typeof p.toolArgs==='string' && p.toolArgs.length<=200 && p.toolArgs.startsWith('{"command":"npm test'));
  assert.equal(p.candidate,'cand-a'); assert.equal(p.role,'implement');
  for(const key of ['startedAt','lastEventAt','elapsedMs','lastText','assistantResponses']) assert.ok(key in p,key);
});
test('driver: idle after agent_settled is a normal completion of the settled run',async()=>{
  const r=await drive('fake/settle-then-hang',{jobTimeoutMs:60000,jobIdleTimeoutMs:500});
  assert.equal(r.exitCode,0); assert.equal(r.reply.status,'completed'); assert.equal(r.reply.summary,'x');
  assert.equal(r.progress.state,'settled'); assert.equal(r.progress.assistantResponses,1);
  assert.equal(r.progress.lastText,JSON.stringify({status:'completed',summary:'x'}));
});
test('driver: a Pi run that exits normally still completes',async()=>{
  const r=await drive('fake/ok',{jobTimeoutMs:60000,jobIdleTimeoutMs:5000});
  assert.equal(r.exitCode,0); assert.equal(r.reply.status,'completed'); assert.equal(r.reply.usage.assistantResponses,1);
});

test('driver: a permission ask is relayed to asks/, pauses the job and resumes with the written answer',async()=>{
  const {artifacts,done}=await launch('fake/ask',{jobTimeoutMs:60000,jobIdleTimeoutMs:5000});
  const ask=await waitFor(path.join(artifacts,'asks','001-u1.ask.json'));
  assert.equal(ask.method,'select'); assert.deepEqual(ask.options,['Allow once','Allow for session (MXC off)','Deny']);
  assert.equal(ask.candidate,'cand-a'); assert.equal(ask.role,'implement'); assert.ok(Date.parse(ask.expiresAt)>Date.now());
  await sleep(1200);
  assert.equal(JSON.parse(await readFile(path.join(artifacts,'progress.json'),'utf8')).state,'awaiting_approval');
  await writeFile(path.join(artifacts,'asks','001-u1.answer.json'),JSON.stringify({value:'Allow once'}));
  const r=await done;
  assert.equal(r.exitCode,0); assert.equal(r.reply.status,'completed'); assert.equal(r.reply.summary,'Allow once');
  assert.equal(r.progress.state,'settled');
});
test('driver: an ask without an answer for the approval limit fails the job as approval_timeout (승인 못 받음)',async()=>{
  const r=await drive('fake/ask',{jobTimeoutMs:60000,approvalTimeoutMs:300});
  assert.equal(r.exitCode,1); assert.equal(r.reply.status,'blocked'); assert.equal(r.reply.code,'approval_timeout');
  assert.match(r.reply.reason,/승인 못 받음/); assert.match(r.reply.reason,/asks\/001-u1\.ask\.json/);
  assert.equal(r.progress.state,'approval_timeout');
  assert.ok(![...RESUBMITTABLE_CODES].includes('approval_timeout'));
});
test('driver: idle and job limits stand still while an ask waits for the user',async()=>{
  const {artifacts,done}=await launch('fake/ask',{jobTimeoutMs:3000,jobIdleTimeoutMs:500});
  await waitFor(path.join(artifacts,'asks','001-u1.ask.json'));
  await sleep(2500);
  await writeFile(path.join(artifacts,'asks','001-u1.answer.json'),JSON.stringify({value:'Deny'}));
  const r=await done;
  assert.equal(r.exitCode,0,JSON.stringify(r.reply)); assert.equal(r.reply.summary,'Deny');
});
test('driver: an answer that is not one of the select options is sent as a cancelled dialog',async()=>{
  const {artifacts,done}=await launch('fake/ask',{jobTimeoutMs:60000});
  await waitFor(path.join(artifacts,'asks','001-u1.ask.json'));
  await writeFile(path.join(artifacts,'asks','001-u1.answer.json'),JSON.stringify({value:'Allow always'}));
  const r=await done;
  assert.equal(r.exitCode,0); assert.equal(r.reply.summary,'cancelled');
});

test('piArguments uses RPC mode, forks continueFrom and keeps --session-dir',()=>{
  const base={role:'implement',artifacts:path.resolve('art')};
  const from=path.resolve('prev','sessions','s.jsonl');
  const args=piArguments({...base,continueFrom:from},{cli:'x.js',model:'m'});
  const fork=args.indexOf('--fork');
  assert.ok(fork>0); assert.equal(args[fork+1],from); assert.ok(!args.includes('--'));
  assert.equal(args[args.indexOf('--mode')+1],'rpc');
  assert.ok(args.includes('--session-dir'));
  const plain=piArguments(base,{cli:'x.js',model:'m'});
  assert.ok(!plain.includes('--fork')); assert.ok(plain.includes('--session-dir'));
  assert.throws(()=>piArguments({...base,continueFrom:'relative/s.jsonl'},{cli:'x.js',model:'m'}));
});
test('jobLimits keeps the driver below the engine timeout and caps idle at the overall limit',()=>{
  assert.deepEqual(jobLimits({jobTimeoutMs:4000},{}),{overallMs:2000,idleMs:null});
  assert.deepEqual(jobLimits({jobTimeoutMs:4000,jobIdleTimeoutMs:100000},{}),{overallMs:2000,idleMs:2000});
  const big=jobLimits({jobTimeoutMs:3600000,jobIdleTimeoutMs:600000},{});
  assert.ok(big.overallMs<3600000 && big.overallMs>=1800000); assert.equal(big.idleMs,600000);
  assert.deepEqual(jobLimits({},{}),{overallMs:900000,idleMs:null});
  assert.equal(jobLimits({},{V2_PI_TIMEOUT_MS:'1234'}).overallMs,1234);
  assert.throws(()=>jobLimits({jobIdleTimeoutMs:-1},{}));
});
test('budget.jobIdleTimeoutMs is validated as an integer in 10..3600000',()=>{
  const ok=structuredClone(template); ok.budget.jobIdleTimeoutMs=600000; assert.doesNotThrow(()=>validateConfig(ok));
  for(const value of [9,3600001,1.5,'x']) { const c=structuredClone(template); c.budget.jobIdleTimeoutMs=value; assert.throws(()=>validateConfig(c),String(value)); }
});
test('the resubmittable codes are the four continuation reasons',()=>{
  assert.deepEqual([...RESUBMITTABLE_CODES],['invalid_reply','provider_error','idle_timeout','job_timeout']);
});

const alpha=result=>result.rounds[0].candidates.find(c=>c.id==='alpha');
async function requests(output) {
  const dirs=(await readdir(path.join(output,'jobs'))).sort();
  return Promise.all(dirs.map(async d=>({dir:path.join(output,'jobs',d),request:JSON.parse(await readFile(path.join(output,'jobs',d,'request.json'),'utf8'))})));
}
test('an idle_timeout continues once by forking the failed job session; requests carry the limits and candidate',async()=>{
  const ctx=await setup({alpha:'idle-then-continue'});
  const result=await runWorkflow({configFile:ctx.configFile,output:ctx.output});
  assert.equal(result.status,'completed'); assert.equal(alpha(result).retried,1);
  const all=await requests(ctx.output);
  for(const {request} of all) {
    assert.equal(request.jobTimeoutMs,ctx.config.budget.jobTimeoutMs); assert.equal(request.jobIdleTimeoutMs,600000);
    if(request.role==='implement') assert.ok(typeof request.candidate==='string');
  }
  const first=all.find(r=>r.request.role==='implement' && r.request.candidate==='alpha' && !r.request.retry);
  const retry=all.find(r=>r.request.role==='implement' && r.request.candidate==='alpha' && r.request.retry);
  assert.equal(retry.request.retry.reason,'idle_timeout');
  assert.equal(retry.request.continueFrom,path.resolve(first.dir,'sessions','s.jsonl'));
  const events=(await readFile(path.join(ctx.output,'events.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  const started=events.filter(e=>e.type==='job_started' && e.role==='implement' && e.candidate==='alpha');
  assert.equal(started.length,2);
  assert.ok(events.some(e=>e.type==='job_resubmitted' && e.reason==='idle_timeout' && e.continueFrom===retry.request.continueFrom));
});
test('a job_timeout without a session is retried fresh on the same workspace',async()=>{
  const ctx=await setup({alpha:'job-timeout-then-ok'});
  const result=await runWorkflow({configFile:ctx.configFile,output:ctx.output});
  assert.equal(result.status,'completed'); assert.equal(alpha(result).retried,1);
  const retry=(await requests(ctx.output)).find(r=>r.request.retry);
  assert.equal(retry.request.retry.reason,'job_timeout'); assert.ok(!('continueFrom' in retry.request));
});

test('progress view reads the journal and open jobs progress, tolerating partial lines',async()=>{
  const out=await temp('bias-tp-view-');
  const runId='abcdef0123456789';
  const lines=[
    {type:'run_started',runId},{type:'round_started',number:1},
    {type:'job_started',job:'0001',role:'implement',candidate:'cand-a',at:'2026-01-01T00:00:00.000Z'},
    {type:'job_started',job:'0002',role:'implement',candidate:'cand-b'},{type:'job_finished',job:'0002'},
  ].map(e=>JSON.stringify(e)).join('\n')+'\n{"type":"job_sta';
  await writeFile(path.join(out,'events.jsonl'),lines);
  await mkdir(path.join(out,'jobs','0001'),{recursive:true});
  await writeFile(path.join(out,'jobs','0001','progress.json'),JSON.stringify({role:'implement',candidate:'cand-a',startedAt:'2026-01-01T00:00:00.000Z',lastEventAt:'2026-01-01T00:04:04.000Z',tool:'bash',toolArgs:'{"command":"npm test"}',state:'running'}));
  const view=readRunProgress(out);
  assert.equal(view.runId,runId); assert.equal(view.round,1); assert.equal(view.jobs.length,1); assert.equal(view.jobs[0].key,'0001');
  const now=Date.parse('2026-01-01T00:04:12.000Z');
  assert.equal(jobLine(view.jobs[0],now),'0001 implement cand-a 4m12s · bash: npm test · idle 0:08');
  const {lines:widget,running}=progressLines([{id:'run-dir',view}],now);
  assert.equal(running,1); assert.equal(widget[0],'bias-workflow abcdef01 · round 1 · 1 running'); assert.equal(widget.length,2);
  const many={runId,round:2,jobs:Array.from({length:MAX_JOB_LINES+3},(_,i)=>({key:String(i+1).padStart(4,'0'),role:'evaluate',candidate:null,at:null,progress:null}))};
  const big=progressLines([{id:'x',view:many}],now);
  assert.equal(MAX_JOB_LINES,8); assert.equal(big.lines.length,1+MAX_JOB_LINES); assert.match(big.lines[0],/\(\+3 not shown\)/);
  assert.deepEqual(readRunProgress(path.join(out,'missing')),{runId:null,round:null,jobs:[]});
});
