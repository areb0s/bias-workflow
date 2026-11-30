import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, readdir, mkdir, symlink, writeFile } from 'node:fs/promises';
import { runWorkflow } from '../src/workflow.mjs';
import { tree } from '../src/storage.mjs';
import { digest } from '../src/contracts.mjs';
import { setup } from './helpers.mjs';

const run=ctx=>runWorkflow({configFile:ctx.configFile,output:ctx.output});
test('actual overlapping processes, same contract, serial independent checks and untouched source',async()=>{
  const ctx=await setup(); const original=await tree(ctx.source);
  const result=await run(ctx);
  assert.equal(result.status,'completed'); assert.equal(result.artifactVerdict,'pass');
  assert.equal(result.rounds[0].adopted,true);
  assert.equal((await tree(ctx.source)).digest,original.digest);
  assert.notEqual(result.accepted.digest,original.digest);
  const writers=result.jobs.filter(j=>j.role==='implement');
  assert.equal(writers.length,2); assert.notEqual(writers[0].pid,writers[1].pid);
  assert.ok(Math.max(...writers.map(j=>j.startedAt))<Math.min(...writers.map(j=>j.endedAt)),'writer process lifetimes actually overlap');
  const dirs=await readdir(path.join(ctx.output,'jobs'));
  const requests=await Promise.all(dirs.map(d=>readFile(path.join(ctx.output,'jobs',d,'request.json'),'utf8').then(JSON.parse)));
  const implementations=requests.filter(r=>r.role==='implement');
  assert.equal(implementations[0].specDigest,implementations[1].specDigest);
  assert.notEqual(implementations[0].workspace,implementations[1].workspace);
  for(const request of requests.filter(r=>r.role==='evaluate')) {
    assert.equal(request.summary,undefined); assert.equal(request.authorReport,undefined);
    assert.equal(request.specDigest,digest(ctx.config.spec));
  }
  const events=(await readFile(path.join(ctx.output,'events.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(e=>e.sequence),events.map((_,i)=>i+1));
  const firstEval=events.findIndex(e=>e.type==='evaluation_started');
  const lastImplementationEnd=Math.max(...events.map((e,i)=>e.type==='job_finished' && e.role==='implement'?i:-1));
  assert.ok(firstEval>lastImplementationEnd);
  assert.equal(result.measurements.mainContextTokens,null);
  assert.equal(result.jobs.every(j=>j.usage===null),true);
});
test('equally correct alternative methods both pass; deterministic base selected on ties',async()=>{
  const ctx=await setup(); const result=await run(ctx);
  assert.deepEqual(result.rounds[0].candidates.map(c=>c.evaluation.verdict),['pass','pass']);
  assert.equal(result.rounds[0].selected,'alpha');
});
test('incorrect fast implementation cannot beat a correct candidate',async()=>{
  const ctx=await setup({alpha:'wrong'}); const result=await run(ctx);
  assert.equal(result.status,'completed'); assert.equal(result.rounds[0].selected,'beta');
  assert.equal(result.rounds[0].candidates[0].evaluation.verdict,'fail');
});
test('missing evidence is unknown, not PASS, and cannot trigger adoption',async()=>{
  const ctx=await setup({evaluator:'unknown-candidate'}); const result=await run(ctx);
  assert.equal(result.status,'completed'); assert.equal(result.rounds[0].adopted,false);
  assert.deepEqual(result.rounds[0].candidates.map(c=>c.evaluation.verdict),['unknown','unknown']);
  const summary=JSON.parse(await readFile(path.join(ctx.output,'summary.json'),'utf8'));
  assert.equal(summary.rounds[0].candidates[0].issues[0].status,'unknown');
});
test('unknown baseline blocks improvement claims',async()=>{
  const ctx=await setup({evaluator:'unknown-all'}); const result=await run(ctx);
  assert.equal(result.status,'blocked'); assert.equal(result.failure.code,'baseline_unknown'); assert.equal(result.artifactVerdict,'unknown');
});
test('non-improving candidates retain the existing baseline',async()=>{
  const ctx=await setup({alpha:'keep',beta:'keep',rounds:3}); const result=await run(ctx);
  assert.equal(result.rounds.length,1); assert.equal(result.rounds[0].adopted,false); assert.equal(result.accepted.digest,result.original.digest);
});
test('beneficial selective integration is separately measured and adopted',async()=>{
  const ctx=await setup({alpha:'double',beta:'triple',integrator:'merge-good'}); const result=await run(ctx);
  assert.equal(result.status,'completed'); const round=result.rounds[0];
  assert.equal(round.integration.status,'accepted'); assert.equal(round.selected,'integration');
  assert.ok(round.integration.evaluation.metrics.arrayReads<round.candidates[0].evaluation.metrics.arrayReads);
  assert.equal(round.integration.evaluation.snapshotDigest,result.accepted.digest);
});
test('broken integration is rejected and the passing base remains selected',async()=>{
  const ctx=await setup({integrator:'merge-bad'}); const result=await run(ctx);
  assert.equal(result.status,'completed'); assert.equal(result.rounds[0].integration.status,'rejected');
  assert.equal(result.rounds[0].integration.evaluation.verdict,'fail'); assert.equal(result.rounds[0].selected,'alpha');
  assert.equal(result.accepted.digest,result.rounds[0].candidates[0].artifact.digest);
});
test('false noChange claim from integrator blocks the round',async()=>{
  const ctx=await setup({integrator:'lie-no-change'}); const result=await run(ctx);
  assert.equal(result.status,'blocked'); assert.equal(result.failure.code,'false_no_change'); assert.equal(result.rounds[0].adopted,false);
});
for(const mode of ['stale-review','missing-evidence','mutate-review','unsupported-pass','missing-finding']) test(`${mode} cannot certify a result`,async()=>{
  const ctx=await setup({evaluator:mode}); const result=await run(ctx);
  assert.equal(result.status,'blocked'); assert.equal(result.artifactVerdict,'unknown'); assert.equal(result.rounds[0].adopted,false);
});
test('infrastructure/permission failure preserves evidence, drains started siblings and accepts no partial winner',async()=>{
  const ctx=await setup({alpha:'blocked'}); const result=await run(ctx);
  assert.equal(result.status,'blocked'); assert.equal(result.failure.code,'candidate_blocked');
  assert.equal(result.jobs.filter(j=>j.role==='implement').length,2);
  assert.equal(result.jobs.filter(j=>j.role==='evaluate').length,0);
  assert.equal(result.rounds[0].adopted,false); assert.equal(result.rounds[0].failures[0].code,'job_blocked');
  const jobDirs=await readdir(path.join(ctx.output,'jobs'));
  const outputs=await Promise.all(jobDirs.map(d=>readFile(path.join(ctx.output,'jobs',d,'process.stdout'),'utf8')));
  assert.ok(outputs.some(s=>s.includes('needs_authorization')));
  assert.ok(result.jobs.some(j=>j.status==='blocked'));
});
test('tampered trusted checker is detected, never used to grant PASS',async()=>{
  const ctx=await setup({alpha:'tamper-check'}); ctx.config.candidates[0].driver.command.push(ctx.verifier); await ctx.save();
  const result=await run(ctx);
  assert.equal(result.status,'blocked'); assert.ok(result.rounds[0].failures.some(f=>f.code==='verifier_changed'));
  assert.equal(result.rounds[0].adopted,false);
});
test('accepted detail evolution is versioned and all artifacts are reevaluated against the new contract',async()=>{
  const ctx=await setup({evolver:'evolve-detail',rounds:2}); const result=await run(ctx);
  assert.equal(result.status,'completed'); assert.equal(result.rounds.length,2);
  const [first,second]=result.rounds;
  assert.equal(first.evolution.status,'accepted'); assert.notEqual(first.specDigest,second.specDigest);
  assert.equal(second.baseline.specDigest,second.specDigest); assert.equal(second.origin.specDigest,second.specDigest);
  assert.equal(second.baseline.findings.some(f=>f.requirementId==='fresh-output' && f.status==='pass'),true);
  assert.equal(result.accepted.specDigest,second.specDigest);
});
test('independent spec reviewer rejection leaves the original contract in force',async()=>{
  const ctx=await setup({evolver:'evolve-detail',specReviewer:'reject-spec',rounds:2}); const result=await run(ctx);
  assert.equal(result.status,'completed'); assert.equal(result.rounds[0].evolution.status,'rejected');
  assert.equal(result.rounds[0].specDigest,result.rounds[1].specDigest);
});
test('core-changing evolution stops for user judgment without rewriting the previous adoption',async()=>{
  const ctx=await setup({evolver:'evolve-core',rounds:2}); const result=await run(ctx);
  assert.equal(result.status,'blocked'); assert.equal(result.failure.code,'core_change');
  assert.equal(result.accepted.specDigest,result.rounds[0].specDigest);
  assert.equal(result.accepted.integrity,'unverified');
  assert.equal(result.artifactVerdict,'unknown');
  assert.ok(await readFile(path.join(ctx.output,'adoption-1.json'),'utf8'));
});
test('existing output is never overwritten',async()=>{
  const ctx=await setup(); await mkdir(ctx.output); await writeFile(path.join(ctx.output,'user.txt'),'keep');
  await assert.rejects(()=>run(ctx)); assert.equal(await readFile(path.join(ctx.output,'user.txt'),'utf8'),'keep');
});
test('output inside source is rejected before execution',async()=>{
  const ctx=await setup(); await assert.rejects(()=>runWorkflow({configFile:ctx.configFile,output:path.join(ctx.source,'run')}),/outside/);
});
test('junction/symlink source entries are rejected, not traversed',async()=>{
  const ctx=await setup(); const outside=path.join(ctx.root,'outside'); await mkdir(outside); await writeFile(path.join(outside,'secret.txt'),'do not copy');
  await symlink(outside,path.join(ctx.source,'link'),process.platform==='win32'?'junction':'dir');
  ctx.config.files=['link']; await ctx.save(); const result=await run(ctx);
  assert.equal(result.status,'blocked'); assert.equal(result.failure.code,'symlink');
});
