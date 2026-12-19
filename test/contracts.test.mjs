import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { digest, validateConfig, validateEvolution, reviewVerdict, better, withinRegressions, median, allRequirements } from '../src/contracts.mjs';
import { relativeFile } from '../src/storage.mjs';

const template=JSON.parse(await readFile(new URL('../examples/local-demo/workflow.json',import.meta.url),'utf8'));
const clone=()=>structuredClone(template);
test('canonical digests ignore key order but preserve exact values',()=>{
  assert.equal(digest({b:2,a:1}),digest({a:1,b:2})); assert.notEqual(digest({a:1}),digest({a:'1'}));
});
test('config is explicit: requirements, measurement producers, thresholds and budgets',()=>{
  assert.doesNotThrow(()=>validateConfig(clone()));
  for(const mutate of [c=>c.checks[0].covers.pop(),c=>c.objectives[0].minImprovement=0,c=>c.budget.rounds=0,c=>c.budget.concurrency=1,c=>c.candidates.pop(),c=>c.checks[0].verifierFiles=[],c=>c.objectives[0].metric='missing',c=>c.evolver=c.evaluator,c=>c.spec.extraAuthority=true]) {
    const config=clone(); mutate(config); assert.throws(()=>validateConfig(config));
  }
});
test('the concretization record is optional, typed, and frozen with the core',()=>{
  const without=clone(); delete without.spec.core.decisions; delete without.spec.core.facts; delete without.spec.core.assumptions;
  assert.doesNotThrow(()=>validateConfig(without));
  const mutations=[
    c=>c.spec.core.decisions=[{question:'q'}],
    c=>c.spec.core.decisions=[{question:'q',answer:'a',extra:1}],
    c=>c.spec.core.facts=[{statement:'s',evidence:[]}],
    c=>c.spec.core.facts=[{statement:'s',evidence:['unique.mjs:x']}],
    c=>c.spec.core.assumptions=['ok',2],
    c=>c.spec.core.nonGoals=['not a field'],
  ];
  for(const mutate of mutations) { const config=clone(); mutate(config); assert.throws(()=>validateConfig(config),`accepted: ${mutate}`); }
  // Decisions, facts and assumptions are part of the core digest: automatic evolution cannot touch them.
  const current=clone().spec;
  const proposal={...structuredClone(current),version:2,parentDigest:digest(current),details:[{id:'new-detail',text:'Within-core detail'}]};
  for(const mutate of [p=>p.core.decisions[0].answer='other',p=>p.core.facts=[],p=>p.core.assumptions.push('new guess')]) {
    const next=structuredClone(proposal); mutate(next); assert.throws(()=>validateEvolution(current,next),/cannot evolve automatically/);
  }
});
test('evolution permits details only, with exact parent/version binding',()=>{
  const current=clone().spec;
  const proposal={...structuredClone(current),version:2,parentDigest:digest(current),details:[{id:'new-detail',text:'Within-core detail'}]};
  assert.doesNotThrow(()=>validateEvolution(current,proposal));
  for(const mutate of [p=>p.core.intent='other',p=>p.parentDigest='0'.repeat(64),p=>p.version=3,p=>p.details=[],p=>p.permissions=['anything']]) {
    const next=structuredClone(proposal); mutate(next); assert.throws(()=>validateEvolution(current,next));
  }
});
test('review requires complete findings, evidence, matching versions and no unsupported PASS',()=>{
  const spec=clone().spec, snapshot='1'.repeat(64);
  const reply={status:'completed',specDigest:digest(spec),snapshotDigest:snapshot,verdict:'pass',findings:allRequirements(spec).map(r=>({requirementId:r.id,status:'pass',reason:'observed assertion',evidence:['unique.mjs']}))};
  assert.equal(reviewVerdict(reply,spec,snapshot),'pass');
  for(const mutate of [r=>r.specDigest='0'.repeat(64),r=>r.snapshotDigest='2'.repeat(64),r=>r.findings.pop(),r=>r.findings[0].evidence=[],r=>r.findings[0].status='unknown',r=>r.findings[1].requirementId=r.findings[0].requirementId]) {
    const next=structuredClone(reply); mutate(next); assert.throws(()=>reviewVerdict(next,spec,snapshot));
  }
});
test('mandatory failures, unknowns and regressions cannot be purchased by a large score',()=>{
  const objectives=[{metric:'latency',direction:'min',minImprovement:2,maxRegression:1},{metric:'memory',direction:'min',minImprovement:1,maxRegression:10}];
  const base={verdict:'pass',metrics:{latency:10,memory:100}};
  assert.equal(better({verdict:'fail',metrics:{latency:1,memory:1}},base,objectives),false);
  assert.equal(better({verdict:'unknown',metrics:{latency:1,memory:1}},base,objectives),false);
  assert.equal(better({verdict:'pass',metrics:{latency:12,memory:1}},base,objectives),false);
  assert.equal(better({verdict:'pass',metrics:{latency:8,memory:105}},base,objectives),true);
  assert.equal(better({verdict:'pass',metrics:{latency:9,memory:100}},base,objectives),false);
  assert.equal(better(base,{...base,verdict:'fail'},objectives),true);
  assert.equal(better(base,{...base,verdict:'unknown'},objectives),false);
});
test('original-baseline guard rejects accumulated small regressions',()=>{
  const objectives=[{metric:'cost',direction:'min',minImprovement:1,maxRegression:5}];
  const result=n=>({verdict:'pass',metrics:{cost:n}});
  assert.equal(withinRegressions(result(108),result(104),objectives),true);
  assert.equal(withinRegressions(result(108),result(100),objectives),false);
  assert.equal(withinRegressions({metrics:{}},result(100),objectives),false);
});
test('portable paths reject traversal, configuration, credentials and dependency trees',()=>{
  assert.equal(relativeFile('src/main.mjs'),'src/main.mjs');
  for(const name of ['../other','/tmp/file','C:/file','a\\b','a/../b','.git/config','.pi/settings.json','AGENTS.md','AGENTS.override.md','CLAUDE.md','.agents/skills/a.md','.env.local','auth.json','node_modules/a','a//b']) assert.throws(()=>relativeFile(name));
});
test('median retains raw-sample central tendency',()=>{assert.equal(median([3,1,2]),2);assert.equal(median([4,1,2,3]),2.5);});

import { validateVerification, parseEvidenceRef, DEFAULT_VERIFICATION } from '../src/contracts.mjs';
test('verification config: defaults, explicit opt-ins, and rejection of unknown or inconsistent fields',()=>{
  assert.deepEqual(validateVerification(undefined),{...DEFAULT_VERIFICATION});
  assert.equal(validateVerification({requireTestEvidence:true}).requireTestEvidence,true);
  const config=clone(); config.verification={noExternalDependencies:true,requiredPaths:['src/index.mjs']}; assert.doesNotThrow(()=>validateConfig(config));
  for(const bad of [{replay:'yes'},{unknown:true},{requiredPaths:['../x']},{requiredPaths:['C:/x']},{maxReplayed:0},{replayTimeoutMs:10},{replay:false,requireTestEvidence:true}]) assert.throws(()=>validateVerification(bad),`${JSON.stringify(bad)} should be rejected`);
});
test('evidence references accept file or file:line; observations are typed and bounded',()=>{
  assert.deepEqual(parseEvidenceRef('src/a.mjs'),{file:'src/a.mjs',line:null});
  assert.deepEqual(parseEvidenceRef('src/a.mjs:42'),{file:'src/a.mjs',line:42});
  assert.throws(()=>parseEvidenceRef('src/a.mjs:0'));
  const spec=clone().spec, snapshot='1'.repeat(64);
  const reply=()=>({status:'completed',specDigest:digest(spec),snapshotDigest:snapshot,verdict:'pass',findings:allRequirements(spec).map(r=>({requirementId:r.id,status:'pass',reason:'observed',evidence:['unique.mjs:1']}))});
  assert.equal(reviewVerdict({...reply(),observations:[{file:'unique.mjs',line:3,severity:'likely',note:'x'}]},spec,snapshot),'pass');
  for(const observations of [[{file:'unique.mjs',severity:'maybe',note:'x'}],[{file:'unique.mjs',severity:'likely'}],[{file:'unique.mjs',line:0,severity:'likely',note:'x'}],[{file:'unique.mjs',severity:'likely',note:'x',extra:1}],'nope']) assert.throws(()=>reviewVerdict({...reply(),observations},spec,snapshot));
});
test('the agreement section is optional, checked against the spec, and outside the spec digest',()=>{
  const agreement={title:'t',outcomes:[{gain:'g',check:'c',covers:['unique-order','input-preserved']}],approach:{chosen:{text:'x',reason:'y'},rejected:[]},effort:{level:'small',text:'e'},risk:{level:'low',text:'r'},completeness:{score:1}};
  const config=clone(); assert.equal(config.agreement,undefined); assert.doesNotThrow(()=>validateConfig(config));
  config.agreement=agreement; assert.doesNotThrow(()=>validateConfig(config)); assert.equal(digest(config.spec),digest(clone().spec));
  for(const mutate of [c=>c.agreement.outcomes[0].covers.pop(),c=>c.agreement.unknown=1,c=>c.agreement=[],c=>c.agreement=null]) {
    const bad=structuredClone(config); mutate(bad); assert.throws(()=>validateConfig(bad),error=>error.code==='invalid_agreement',`accepted: ${mutate}`);
  }
});
test('check coverage may name detail requirements, never derived constraints or unknown ids',()=>{
  const config=clone(); config.spec.details=[{id:'extra-detail',text:'A detail the trusted check also exercises'}]; config.checks[0].covers.push('extra-detail');
  assert.doesNotThrow(()=>validateConfig(config));
  for(const bad of ['constraint-1','nope']) { const c=structuredClone(config); c.checks[0].covers.push(bad); assert.throws(()=>validateConfig(c),bad); }
});
