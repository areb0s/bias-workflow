import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { pendingAsks, askClosed, writeAnswer, answerFor } from '../src/asks.mjs';

async function temp(prefix) {
  let scratch=process.env.TMPDIR || os.tmpdir();
  if(process.platform==='win32') scratch=scratch.replace(/^\/([a-z])\//i,'$1:/');
  return mkdtemp(path.join(scratch,prefix));
}
async function ask(output,job,key,body=JSON.stringify({id:key,method:'select',options:['Allow once','Deny']})) {
  const dir=path.join(output,'jobs',job,'asks'); await mkdir(dir,{recursive:true});
  await writeFile(path.join(dir,`${key}.ask.json`),body);
  return dir;
}

test('pendingAsks lists open asks by job then key and skips answered, finished and unreadable ones',async()=>{
  const output=await temp('bias-asks-');
  await ask(output,'002-b','001-u1');
  const first=await ask(output,'001-a','002-u2'); await ask(output,'001-a','001-u1');
  await ask(output,'001-a','003-u3'); await writeFile(path.join(first,'003-u3.answer.json'),'{"cancelled":true}\n');
  await ask(output,'001-a','004-u4','{"id":'); // partial write
  await ask(output,'001-a','005-u5','null');
  await ask(output,'003-c','001-u1'); await writeFile(path.join(output,'jobs','003-c','terminal.json'),'{}');
  await mkdir(path.join(output,'jobs','004-d'),{recursive:true}); // no asks dir
  const found=pendingAsks(output);
  assert.deepEqual(found.map(e=>[path.basename(e.jobDir),e.key]),[['001-a','001-u1'],['001-a','002-u2'],['002-b','001-u1']]);
  assert.equal(found[0].ask.method,'select');
  assert.equal(found[0].answerFile,path.join(first,'001-u1.answer.json'));
  assert.deepEqual(pendingAsks(path.join(output,'missing')),[]);
});
test('askClosed turns true once answered or once the job ends',async()=>{
  const output=await temp('bias-asks-');
  await ask(output,'001-a','001-u1'); await ask(output,'002-b','001-u1');
  const [a,b]=pendingAsks(output);
  assert.equal(askClosed(a),false); assert.equal(askClosed(b),false);
  writeAnswer(a.answerFile,{value:'Allow once'});
  await writeFile(path.join(b.jobDir,'terminal.json'),'{}');
  assert.equal(askClosed(a),true); assert.equal(askClosed(b),true);
  assert.deepEqual(pendingAsks(output),[]);
});
test('writeAnswer writes the whole answer and leaves no temp file',async()=>{
  const output=await temp('bias-asks-');
  const dir=await ask(output,'001-a','001-u1');
  writeAnswer(path.join(dir,'001-u1.answer.json'),{confirmed:true});
  assert.deepEqual(JSON.parse(await readFile(path.join(dir,'001-u1.answer.json'),'utf8')),{confirmed:true});
  assert.deepEqual((await readdir(dir)).filter(n=>n.endsWith('.tmp')),[]);
});
test('answerFor maps a dialog result to the answer body, cancelling anything else',()=>{
  assert.deepEqual(answerFor('select',undefined),{cancelled:true});
  assert.deepEqual(answerFor('confirm',null),{cancelled:true});
  assert.deepEqual(answerFor('confirm',true),{confirmed:true});
  assert.deepEqual(answerFor('confirm',false),{confirmed:false});
  assert.deepEqual(answerFor('confirm','yes'),{cancelled:true});
  assert.deepEqual(answerFor('select','Deny'),{value:'Deny'});
  assert.deepEqual(answerFor('input',''),{value:''});
  assert.deepEqual(answerFor('select',3),{cancelled:true});
});
