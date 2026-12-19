import test from 'node:test';
import assert from 'node:assert/strict';
import { runProcess, parseReply, parallelMap, expandCommand } from '../src/process.mjs';

const execute=(script,extra={})=>runProcess({command:[process.execPath,'-e',script],cwd:process.cwd(),input:'',timeoutMs:3000,maxOutputBytes:4096,...extra});
test('argv input/output protocol is strict and shell-free',async()=>{
  const result=await execute('let s="";process.stdin.setEncoding("utf8");process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>console.log(JSON.stringify({status:"completed",input:s})))',{input:'한글; $(never a shell)'});
  assert.equal(parseReply(result).input,'한글; $(never a shell)');
  assert.ok(result.pid>0);
  assert.throws(()=>parseReply({...result,stdout:'log\n{"status":"completed"}'}));
});
test('nonzero exit, malformed JSON and explicit BLOCKED are not success',async()=>{
  const nonzero=await execute('console.log("{}");process.exitCode=1'); assert.equal(nonzero.status,'failed'); assert.throws(()=>parseReply(nonzero));
  const bad=await execute('console.log("not-json")'); assert.throws(()=>parseReply(bad));
  const blocked=await execute('console.log(JSON.stringify({status:"blocked",reason:"needs_authorization"}))'); assert.throws(()=>parseReply(blocked));
});
test('timeout terminates owned work and retains an explicit blocked reason',async()=>{
  const result=await execute('setInterval(()=>{},1000)',{timeoutMs:150}); assert.equal(result.status,'blocked');assert.equal(result.reason,'timeout');
});
test('a paused process is not timed out until the pause allowance runs out',async()=>{
  const waited=await execute('setTimeout(()=>console.log(JSON.stringify({status:"completed"})),500)',{timeoutMs:150,isPaused:()=>true,pausePollMs:20});
  assert.equal(waited.status,'completed');
  const stuck=await execute('setInterval(()=>{},1000)',{timeoutMs:150,isPaused:()=>true,pausePollMs:20,maxPausedMs:100});
  assert.equal(stuck.status,'blocked'); assert.equal(stuck.reason,'timeout');
});
test('a driver blocked reason such as an unanswered approval is kept in the failure',()=>{
  const result={status:'blocked',stdout:'{"status":"blocked","code":"approval_timeout","reason":"승인 못 받음: x"}',reason:'nonzero_exit',exitCode:1};
  assert.throws(()=>parseReply(result),e=>e.code==='job_blocked' && e.message.includes('; 승인 못 받음: x'));
});
test('output limit and cancellation are not truncated successes',async()=>{
  const result=await execute('process.stdout.write("x".repeat(20000));setInterval(()=>{},1000)',{maxOutputBytes:1024});
  assert.equal(result.status,'blocked');assert.equal(result.reason,'output_limit');assert.ok(Buffer.byteLength(result.stdout)<=1024);
  const controller=new AbortController(); controller.abort();
  const cancelled=await execute('process.exit(0)',{signal:controller.signal}); assert.equal(cancelled.reason,'aborted');assert.equal(cancelled.pid,null);
});
test('scheduler does not start queued lanes after failure and waits for active siblings',async()=>{
  const started=[],ended=[];
  const results=await parallelMap([0,1,2,3],2,async item=>{
    started.push(item); await new Promise(r=>setTimeout(r,item===0?10:50));
    if(item===0) throw new Error('infrastructure'); ended.push(item); return item;
  });
  assert.deepEqual(started,[0,1]); assert.deepEqual(ended,[1]);
  assert.deepEqual(results.map(r=>r.status),['rejected','fulfilled','rejected','rejected']);
});
test('command substitution replaces only documented path placeholders',()=>{
  assert.deepEqual(expandCommand(['node','{configDir}/check.mjs','{workspace}','${SECRET}'],{configDir:'/config',workspace:'/work',artifacts:'/logs'}),['node','/config/check.mjs','/work','${SECRET}']);
});
