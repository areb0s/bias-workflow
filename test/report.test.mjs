import test from 'node:test';
import assert from 'node:assert/strict';
import { compactSummary, SUMMARY_LIMIT_BYTES } from '../src/report.mjs';

test('main-session report stays bounded without hiding unknown/failure counts',()=>{
  const rounds=Array.from({length:20},(_,number)=>({number,adopted:false,selected:'baseline',accepted:{verdict:'pass'},candidates:Array.from({length:16},(_,id)=>({id:'candidate-'+id,evaluation:{verdict:'unknown',metrics:Object.fromEntries(Array.from({length:100},(_,i)=>['metric'+i,100])),findings:Array.from({length:32},(_,i)=>({requirementId:'r'+i,status:'unknown',reason:'근거 부족'.repeat(1000)}))}}))}));
  const result={status:'completed',failure:null,artifactVerdict:'pass',runId:'example',specDigest:'0'.repeat(64),accepted:{digest:'1'.repeat(64),specDigest:'0'.repeat(64),verdict:'pass',integrity:'verified',path:'/owned/output'},rounds,measurements:{elapsedMs:1}};
  const summary=compactSummary(result);
  assert.ok(Buffer.byteLength(JSON.stringify(summary,null,2)+'\n')<=SUMMARY_LIMIT_BYTES);
  assert.equal(summary.counts.unknownCandidates,320); assert.equal(summary.counts.unknownFindings,10240);
  assert.equal(summary.truncated,true); assert.equal(summary.evidence,'result.json'); assert.equal(summary.mainContextTokens,null);
});

test('mainToVerify lists unknown findings, non-certain observations and verification warnings of the selected result, bounded',()=>{
  const evaluation={evaluation:'e0002',verdict:'pass',metrics:{m:1},findings:[{requirementId:'a',status:'pass',reason:'ok'},{requirementId:'b',status:'unknown',reason:'no evidence'}],observations:[{file:'x.mjs',line:3,severity:'likely',note:'rollover'},{file:'x.mjs',severity:'certain',note:'typo'}],verification:{items:[{class:'warning:no-test-evidence',detail:'none'},{class:'contradicted-claim',detail:'x'}]}};
  const result={status:'completed',failure:null,artifactVerdict:'pass',runId:'r',specDigest:'0'.repeat(64),accepted:null,rounds:[{number:1,adopted:true,selected:'alpha',accepted:{verdict:'pass'},candidates:[{id:'alpha',evaluation},{id:'beta',evaluation:{...evaluation,findings:[],observations:[{file:'y',severity:'possible',note:'not selected'}]}}]}],measurements:{elapsedMs:1}};
  const items=compactSummary(result).mainToVerify;
  assert.deepEqual(items.map(i=>i.kind),['unknown-finding','observation','verification-warning']);
  assert.equal(items[1].file,'x.mjs:3');
  assert.equal(items.some(i=>i.note==='not selected'),false);
});
