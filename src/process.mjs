import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { writeFile } from 'node:fs/promises';
import { insist } from './contracts.mjs';

// argv only: no shell interpolation, implicit retries, alternate runner or permission fallback.
// onStdout(chunk) observes stdout as it arrives (progress tracking); it never alters the result.
// keepStdinOpen writes input without closing stdin; onSpawn(child) then owns further stdin writes.
// isPaused() (polled every pausePollMs) suspends the timeout while it returns true, e.g. while a
// permission ask waits for the user; the remaining time resumes afterwards. A pause longer than
// maxPausedMs stops the process as a timeout.
export const APPROVAL_TIMEOUT_MS = 24*60*60*1000;
export async function runProcess({command,cwd,input='',timeoutMs,maxOutputBytes,signal,logPrefix,detached=true,onStdout,env,keepStdinOpen=false,onSpawn,isPaused,maxPausedMs=APPROVAL_TIMEOUT_MS+60000,pausePollMs=1000}) {
  const startedAt=Date.now(), start=performance.now();
  const result=await new Promise(resolve => {
    let child, timer, pausePoll, stopped, done=false, stdout=[], stderr=[], size=0, remaining=timeoutMs, armedAt=0, pausedSince=null;
    const arm=()=>{ armedAt=Date.now(); timer=setTimeout(()=>stop('timeout'),remaining); };
    const paused=()=>{ try { return isPaused()===true; } catch { return false; } };
    function stop(reason) {
      if (done || stopped) return;
      stopped=reason;
      if (!child?.pid) return;
      if (process.platform === 'win32') {
        // Only the process tree created by this invocation, never a shared service.
        const killer=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true});
        killer.on('error',()=>child.kill());
      } else {
        try { if (detached) process.kill(-child.pid,'SIGKILL'); else child.kill('SIGKILL'); }
        catch { try { child.kill('SIGKILL'); } catch {} }
      }
    }
    const abort=()=>stop('aborted');
    function finish(code, error) {
      if (done) return; done=true;
      clearTimeout(timer); clearInterval(pausePoll); signal?.removeEventListener('abort',abort);
      resolve({pid:child?.pid ?? null,status:stopped || error ? 'blocked' : code === 0 ? 'completed' : 'failed',reason:stopped ?? (error ? 'spawn_failure' : code === 0 ? null : 'nonzero_exit'),exitCode:code,error:error?.message ?? null,stdout:Buffer.concat(stdout).toString('utf8'),stderr:Buffer.concat(stderr).toString('utf8'),startedAt,endedAt:Date.now(),elapsedMs:performance.now()-start});
    }
    if (signal?.aborted) { stopped='aborted'; finish(null); return; }
    try { child=spawn(command[0],command.slice(1),{cwd,...(env ? {env} : {}),stdio:['pipe','pipe','pipe'],shell:false,windowsHide:true,detached:detached && process.platform !== 'win32'}); }
    catch(error) { finish(null,error); return; }
    for (const [stream,buffer] of [[child.stdout,stdout],[child.stderr,stderr]]) stream.on('data',chunk=>{
      const remaining=Math.max(0,maxOutputBytes-size);
      if (remaining) buffer.push(chunk.subarray(0,remaining));
      size+=chunk.length;
      if (size>maxOutputBytes) stop('output_limit');
      if (onStdout && stream===child.stdout && remaining) { try { onStdout(chunk.subarray(0,remaining)); } catch {} }
    });
    child.on('error',error=>finish(null,error));
    child.on('close',code=>finish(code));
    child.stdin.on('error',()=>{}); // EPIPE is explained by exitCode/terminal state.
    if (keepStdinOpen) child.stdin.write(input); else child.stdin.end(input);
    if (onSpawn) { try { onSpawn(child); } catch {} }
    signal?.addEventListener('abort',abort,{once:true});
    if (signal?.aborted) abort();
    arm();
    if (isPaused) pausePoll=setInterval(()=>{
      if (done || stopped) return;
      const now=Date.now();
      if (paused()) {
        if (pausedSince===null) { clearTimeout(timer); remaining=Math.max(0,remaining-(now-armedAt)); pausedSince=now; }
        else if (now-pausedSince>maxPausedMs) stop('timeout');
      } else if (pausedSince!==null) { pausedSince=null; arm(); }
    },pausePollMs);
  });
  if (logPrefix) await Promise.all([
    writeFile(logPrefix+'.stdout',result.stdout,{flag:'wx'}),
    writeFile(logPrefix+'.stderr',result.stderr,{flag:'wx'})
  ]);
  return result;
}
// Driver-reported blocks the engine may answer with one resubmit on the same workspace: the model's
// final reply was not a JSON object, the model/provider failed mid-run, or the driver stopped Pi for
// going idle or exceeding the job limit. Permission denials, extension failures, output limits,
// spawn failures and incomplete runs are never resubmitted.
export const RESUBMITTABLE_CODES = Object.freeze(['invalid_reply','provider_error','idle_timeout','job_timeout']);
export function parseReply(result,label='driver') {
  let parsed=null;
  try { parsed=JSON.parse(result.stdout); } catch {}
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.status === 'blocked' && RESUBMITTABLE_CODES.includes(parsed.code)) insist(false,parsed.code,`${label}: ${parsed.reason ?? parsed.code}`);
  // A driver's own blocked reason (e.g. "승인 못 받음" after an unanswered permission ask) is kept.
  const driverReason=parsed && typeof parsed === 'object' && parsed.status === 'blocked' && typeof parsed.reason === 'string' ? '; '+parsed.reason.slice(0,500) : '';
  insist(result.status === 'completed', 'job_blocked', `${label}: ${result.reason}; exit=${result.exitCode}${result.error ? '; '+result.error : ''}${driverReason}`);
  insist(parsed !== null, 'invalid_reply', `${label}: stdout must contain exactly one JSON object`);
  insist(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'invalid_reply', `${label}: object required`);
  insist(parsed.status === 'completed', 'job_blocked', `${label}: ${parsed.reason ?? 'did not complete'}`);
  return parsed;
}
export async function parallelMap(items,concurrency,fn) {
  let next=0, failed=false;
  const results=new Array(items.length);
  // Observe every lane. Failure never causes an early successful round or orphaned work.
  await Promise.all(Array.from({length:Math.min(concurrency,items.length)},async()=>{
    while(next<items.length && !failed) {
      const index=next++;
      try { results[index]={status:'fulfilled',value:await fn(items[index],index)}; }
      catch(reason) { failed=true; results[index]={status:'rejected',reason}; }
    }
  }));
  for(let i=0;i<results.length;i++) if(!results[i]) results[i]={status:'rejected',reason:new Error('Not started after lane infrastructure failure')};
  return results;
}
export function expandCommand(command,values) {
  return command.map(arg=>arg.replace(/\{(configDir|workspace|artifacts)\}/g,(_,key)=>values[key]));
}
