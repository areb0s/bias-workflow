import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePiEvents, piArguments, promptFor } from '../src/pi-driver.mjs';

const end=(reply={status:'completed'},stopReason='stop',usage={input:10,output:5,cacheRead:2,cacheWrite:0})=>({type:'message_end',message:{role:'assistant',content:[{type:'text',text:JSON.stringify(reply)}],stopReason,usage}});
const lines=events=>events.map(JSON.stringify).join('\n')+'\n';
const settled={type:'agent_settled',aborted:false};
test('Pi adapter waits for settled and complete stop, not exit code or agent_end',()=>{
  assert.equal(parsePiEvents(lines([end(),settled])).status,'completed');
  assert.throws(()=>parsePiEvents(lines([end(),{type:'agent_end',willRetry:false}])));
  for(const stop of ['error','aborted','length','toolUse']) assert.throws(()=>parsePiEvents(lines([end({},stop),settled])));
  assert.throws(()=>parsePiEvents(lines([end(),{...settled,aborted:true}])));
  assert.throws(()=>parsePiEvents(lines([end(),settled,{type:'agent_start'}])));
});
test('Pi permission and infrastructure failures cannot be hidden by a later success',()=>{
  const denial={type:'tool_execution_end',isError:true,result:{content:[{text:'needs_authorization: user denied'}]}};
  assert.throws(()=>parsePiEvents(lines([denial,end(),settled])),/permission/);
  assert.throws(()=>parsePiEvents(lines([{type:'extension_error'},end(),settled])),/infrastructure/);
});
test('usage counts authoritative messages only and keeps absent usage unknown',()=>{
  const events=[{type:'message_update',usage:{input:1000}},{type:'agent_end',messages:[end().message]},end(),settled];
  const reply=parsePiEvents(lines(events));assert.equal(reply.usage.input,10);assert.equal(reply.usage.output,5);assert.equal(reply.usage.assistantResponses,1);
  assert.equal(parsePiEvents(lines([end({},'stop',null),settled])).usage,null);
});
test('LF framing preserves Unicode separators inside JSON strings',()=>{
  assert.equal(parsePiEvents(lines([end({status:'completed',summary:'one\u2028two\u2029three'}),settled])).summary,'one\u2028two\u2029three');
});
test('reader role excludes write/bash and MCP without disabling permission extensions',()=>{
  const request={role:'evaluate',artifacts:'/artifacts'};
  const args=piArguments(request,{cli:'/pi/cli.js',model:'provider/model'});
  assert.equal(args[args.indexOf('--tools')+1],'read,grep,find,ls');
  assert.equal(args[args.indexOf('--exclude-tools')+1],'mcp__*');
  for(const forbidden of ['--no-extensions','--approve','--no-approve','--api-key','--no-context-files']) assert.equal(args.includes(forbidden),false);
  assert.ok(piArguments({...request,role:'review-spec'},{cli:'/pi/cli.js',model:'provider/model'}).includes('--no-tools'));
  assert.throws(()=>piArguments(request,{cli:'/pi/cli.js'}));
});
test('candidate freedom and evaluator uncertainty are explicit prompt boundaries',()=>{
  assert.match(promptFor({role:'implement'}),/implementation methods are yours/);
  assert.match(promptFor({role:'evaluate'}),/Missing evidence means unknown/);
  assert.match(promptFor({role:'evolve'}),/Only details can change/);
  assert.throws(()=>promptFor({role:'other'}));
});

test('thinking level is passed through to Pi only when given, and validated',()=>{
  const request={role:'implement',artifacts:'/artifacts'};
  const plain=piArguments(request,{cli:'/pi/cli.js',model:'p/m'});
  assert.equal(plain.includes('--thinking'),false);
  const high=piArguments(request,{cli:'/pi/cli.js',model:'p/m',thinking:'high'});
  assert.equal(high[high.indexOf('--thinking')+1],'high');
  assert.throws(()=>piArguments(request,{cli:'/pi/cli.js',model:'p/m',thinking:'turbo'}));
});
test('implementer reports commands verbatim; evaluator reports file:line evidence and observations without method preference',()=>{
  assert.match(promptFor({role:'implement'}),/commandsRun/);
  assert.match(promptFor({role:'implement'}),/re-runs, in a copy of your delivered workspace/);
  assert.doesNotMatch(promptFor({role:'implement'}),/you must use|node --test/);
  assert.match(promptFor({role:'evaluate'}),/file:LINE/);
  assert.match(promptFor({role:'evaluate'}),/observations/);
  assert.match(promptFor({role:'evaluate'}),/cannot settle from the files is unknown, never pass/);
});
test('a reply that is not a JSON object is reported as invalid_reply, not salvaged',()=>{
  const prose={type:'message_end',message:{role:'assistant',content:[{type:'text',text:'The spec does not say.\n\n{"status":"completed"}'}],stopReason:'stop',usage:{input:1,output:1,cacheRead:0,cacheWrite:0}}};
  assert.throws(()=>parsePiEvents(lines([prose,settled])),e=>e.code==='invalid_reply');
  assert.match(promptFor({role:'implement'}),/request\.retry/);
});
test('a model error at the end of the run is reported as provider_error with the message',()=>{
  const failed={type:'message_end',message:{role:'assistant',content:[],stopReason:'error',errorMessage:'The model failed mid-stream.',usage:null}};
  assert.throws(()=>parsePiEvents(lines([failed,settled])),e=>e.code==='provider_error' && /mid-stream/.test(e.message));
  assert.throws(()=>parsePiEvents(lines([end({},'length'),settled])),e=>e.code==='pi_incomplete');
});
