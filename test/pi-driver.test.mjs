import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { mkdtemp, mkdir, realpath } from 'node:fs/promises';
import { parsePiEvents, piArguments, promptFor, sandboxReadonly, approvalLimit, uiResponse } from '../src/pi-driver.mjs';
import { APPROVAL_TIMEOUT_MS } from '../src/process.mjs';

async function temp(prefix) {
  let scratch=process.env.TMPDIR || os.tmpdir();
  if(process.platform==='win32') scratch=scratch.replace(/^\/([a-z])\//i,'$1:/');
  return mkdtemp(path.join(scratch,prefix));
}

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
test('for the implement role a denied tool call is recorded and reported only when the worker still completes with a valid reply',()=>{
  const denial={type:'tool_execution_end',toolName:'bash',isError:true,result:{content:[{type:'text',text:'needs_authorization: irreversible deletion'}]}};
  const other={type:'tool_execution_end',toolName:'bash',isError:true,result:{content:[{type:'text',text:'exit code 1'}]}};
  const on={reportPermissionBlocks:true};
  const reply=parsePiEvents(lines([denial,other,end({status:'completed',summary:'done',permissionBlocks:[{tool:'forged'}]}),settled]),on);
  assert.equal(reply.status,'completed'); assert.equal(reply.summary,'done');
  assert.deepEqual(reply.permissionBlocks,[{tool:'bash',detail:'needs_authorization: irreversible deletion'}]);
  // strict default is unchanged, and a model cannot supply the field itself
  assert.throws(()=>parsePiEvents(lines([denial,end(),settled])),/permission/);
  assert.equal('permissionBlocks' in parsePiEvents(lines([end({status:'completed',permissionBlocks:[{tool:'forged'}]}),settled]),on),false);
  // every ending other than a valid completed reply is the permission failure, never a resubmittable code
  const prose={type:'message_end',message:{role:'assistant',content:[{type:'text',text:'not JSON'}],stopReason:'stop',usage:null}};
  const failed={type:'message_end',message:{role:'assistant',content:[],stopReason:'error',errorMessage:'x',usage:null}};
  for(const events of [[denial,end({status:'blocked',reason:'cannot continue'}),settled],[denial,prose,settled],[denial,failed,settled],[denial,end({},'length'),settled],[denial,end()]])
    assert.throws(()=>parsePiEvents(lines(events),on),e=>/permission/.test(e.message) && e.code===undefined);
  assert.throws(()=>parsePiEvents(lines([denial,{type:'extension_error'},end(),settled]),on),/infrastructure/);
  const many=Array.from({length:30},()=>denial), long={...denial,toolName:undefined,result:{content:[{type:'text',text:'permission denied '+'x'.repeat(500)}]}};
  assert.equal(parsePiEvents(lines([...many,end(),settled]),on).permissionBlocks.length,20);
  const [block]=parsePiEvents(lines([long,end(),settled]),on).permissionBlocks; assert.equal(block.tool,'unknown'); assert.equal(block.detail.length,200);
  assert.match(promptFor({role:'implement'}),/do not retry it or work around it/);
  assert.match(promptFor({role:'evaluate'}),/reply with the final JSON object immediately and stop/);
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
  assert.equal(args[args.indexOf('--mode')+1],'rpc');
  assert.equal(args[args.indexOf('--session-dir')+1],path.join('/artifacts','sessions'));
  assert.equal(args.includes('--'),false);
});
test('uiResponse answers only with a value the dialog offered, otherwise cancels',()=>{
  const select={id:'u1',method:'select',options:['Allow once','Deny']}, confirm={id:'u2',method:'confirm'};
  assert.deepEqual(uiResponse(select,{cancelled:true}),{type:'extension_ui_response',id:'u1',cancelled:true});
  assert.deepEqual(uiResponse(select,{value:'Allow once'}),{type:'extension_ui_response',id:'u1',value:'Allow once'});
  assert.deepEqual(uiResponse(select,{value:'Allow forever'}),{type:'extension_ui_response',id:'u1',cancelled:true});
  assert.deepEqual(uiResponse(select,{value:1}),{type:'extension_ui_response',id:'u1',cancelled:true});
  assert.deepEqual(uiResponse(confirm,{confirmed:false}),{type:'extension_ui_response',id:'u2',confirmed:false});
  assert.deepEqual(uiResponse(confirm,{confirmed:'yes'}),{type:'extension_ui_response',id:'u2',cancelled:true});
  for(const bad of [null,undefined,'Allow once',42]) assert.deepEqual(uiResponse(select,bad),{type:'extension_ui_response',id:'u1',cancelled:true});
  assert.deepEqual(uiResponse({id:'u3',method:'input'},{value:'text'}),{type:'extension_ui_response',id:'u3',value:'text'});
});
test('approvalLimit defaults to 24h, takes the request or env value and refuses anything longer or invalid',()=>{
  assert.equal(APPROVAL_TIMEOUT_MS,86400000);
  assert.equal(approvalLimit({},{}),APPROVAL_TIMEOUT_MS);
  assert.equal(approvalLimit({approvalTimeoutMs:300},{V2_APPROVAL_TIMEOUT_MS:'900'}),300);
  assert.equal(approvalLimit({},{V2_APPROVAL_TIMEOUT_MS:'900'}),900);
  for(const value of [APPROVAL_TIMEOUT_MS+1,0,-5,1.5]) assert.throws(()=>approvalLimit({approvalTimeoutMs:value},{}),String(value));
  assert.throws(()=>approvalLimit({},{V2_APPROVAL_TIMEOUT_MS:'x'}));
});
test('sandboxReadonly lists engine-owned paths and node_modules link targets once, ignoring relative paths',async()=>{
  const root=await temp('bias-ro-');
  const workspace=path.join(root,'ws'), artifacts=path.join(root,'art'), evidence=path.join(root,'ev'), donor=path.join(root,'donor');
  const target=path.join(root,'store','x'), scopedTarget=path.join(root,'store','y'), session=path.join(root,'prev','sessions','s.jsonl');
  for(const dir of [path.join(workspace,'node_modules','@s'),path.join(workspace,'node_modules','plain'),artifacts,evidence,donor,target,scopedTarget]) await mkdir(dir,{recursive:true});
  fs.symlinkSync(target,path.join(workspace,'node_modules','x'),'junction');
  fs.symlinkSync(scopedTarget,path.join(workspace,'node_modules','@s','y'),'junction');
  const flip=value=>process.platform==='win32' ? value.toUpperCase() : value;
  const list=await sandboxReadonly({workspace,artifacts,evidenceRoot:evidence,donors:[{path:donor},{path:flip(donor)},{path:'relative/donor'}],continueFrom:session});
  assert.deepEqual(list.slice(0,4),[artifacts,evidence,donor,path.dirname(session)]);
  assert.deepEqual(list.slice(4).sort(),[await realpath(target),await realpath(scopedTarget)].sort());
  assert.equal(list.some(p=>!path.isAbsolute(p)),false);
  assert.equal(list.includes(path.join(workspace,'node_modules','plain')),false);
  assert.deepEqual(await sandboxReadonly({artifacts:'rel',workspace:path.join(root,'missing')}),[]);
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
