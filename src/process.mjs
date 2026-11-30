import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { writeFile } from 'node:fs/promises';
import { insist } from './contracts.mjs';

// argv only: no shell interpolation, implicit retries, alternate runner or permission fallback.
export async function runProcess({command,cwd,input='',timeoutMs,maxOutputBytes,signal,logPrefix,detached=true}) {
  const startedAt=Date.now(), start=performance.now();
  const result=await new Promise(resolve => {
    let child, timer, stopped, done=false, stdout=[], stderr=[], size=0;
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
      clearTimeout(timer); signal?.removeEventListener('abort',abort);
      resolve({pid:child?.pid ?? null,status:stopped || error ? 'blocked' : code === 0 ? 'completed' : 'failed',reason:stopped ?? (error ? 'spawn_failure' : code === 0 ? null : 'nonzero_exit'),exitCode:code,error:error?.message ?? null,stdout:Buffer.concat(stdout).toString('utf8'),stderr:Buffer.concat(stderr).toString('utf8'),startedAt,endedAt:Date.now(),elapsedMs:performance.now()-start});
    }
    if (signal?.aborted) { stopped='aborted'; finish(null); return; }
    try { child=spawn(command[0],command.slice(1),{cwd,stdio:['pipe','pipe','pipe'],shell:false,windowsHide:true,detached:detached && process.platform !== 'win32'}); }
    catch(error) { finish(null,error); return; }
    for (const [stream,buffer] of [[child.stdout,stdout],[child.stderr,stderr]]) stream.on('data',chunk=>{
      const remaining=Math.max(0,maxOutputBytes-size);
      if (remaining) buffer.push(chunk.subarray(0,remaining));
      size+=chunk.length;
      if (size>maxOutputBytes) stop('output_limit');
    });
    child.on('error',error=>finish(null,error));
    child.on('close',code=>finish(code));
    child.stdin.on('error',()=>{}); // EPIPE is explained by exitCode/terminal state.
    child.stdin.end(input);
    signal?.addEventListener('abort',abort,{once:true});
    if (signal?.aborted) abort();
    timer=setTimeout(()=>stop('timeout'),timeoutMs);
  });
  if (logPrefix) await Promise.all([
    writeFile(logPrefix+'.stdout',result.stdout,{flag:'wx'}),
    writeFile(logPrefix+'.stderr',result.stderr,{flag:'wx'})
  ]);
  return result;
}
export function parseReply(result,label='driver') {
  // A driver that reports the model's own reply as malformed ({status:'blocked', code:'invalid_reply'},
  // normally with a nonzero exit) is distinguished from every other block so the engine can resubmit
  // that job once. Any other nonzero exit, timeout or unparsable stdout stays job_blocked/invalid_reply
  // of the driver protocol itself and is not retried.
  let parsed=null;
  try { parsed=JSON.parse(result.stdout); } catch {}
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.status === 'blocked' && parsed.code === 'invalid_reply') insist(false,'invalid_reply',`${label}: ${parsed.reason ?? 'model reply was not a JSON object'}`);
  insist(result.status === 'completed', 'job_blocked', `${label}: ${result.reason}; exit=${result.exitCode}${result.error ? '; '+result.error : ''}`);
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
