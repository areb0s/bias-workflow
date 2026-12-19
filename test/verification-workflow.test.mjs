import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { runWorkflow } from '../src/workflow.mjs';
import { setup } from './helpers.mjs';

const run=ctx=>runWorkflow({configFile:ctx.configFile,output:ctx.output});
const alpha=result=>result.rounds[0].candidates.find(c=>c.id==='alpha');

test('a worker transcript is replayed against the delivered artifact and recorded with the evaluation',async()=>{
  const ctx=await setup({alpha:'transcript-ok'}); const result=await run(ctx);
  assert.equal(result.status,'completed');
  const v=alpha(result).evaluation.verification;
  assert.equal(v.transcript,'replayed'); assert.equal(v.replay.summary.testRunsPassing,1); assert.equal(v.replay.claims[0].verdict,'corroborated');
  assert.deepEqual(v.blocking,[]); assert.equal(alpha(result).evaluation.verdict,'pass');
  // the sibling without a transcript is not penalised unless test evidence is required
  const beta=result.rounds[0].candidates.find(c=>c.id==='beta');
  assert.equal(beta.evaluation.verification.transcript,'unavailable'); assert.equal(beta.evaluation.verdict,'pass');
  const record=JSON.parse(await readFile(path.join(ctx.output,alpha(result).evaluation.evidence.replace('result.json','verification.json')),'utf8'));
  assert.equal(record.replay.summary.testRunsPassing,1);
  assert.equal(alpha(result).provenance,undefined);
});
test('a delivery that contradicts what the worker tested fails even though the trusted checks pass',async()=>{
  const ctx=await setup({alpha:'transcript-lie'}); const result=await run(ctx);
  assert.equal(result.status,'completed');
  const e=alpha(result).evaluation;
  assert.equal(e.checks.every(c=>c.passed),true);
  assert.equal(e.verdict,'fail');
  assert.ok(e.verification.blocking.includes('contradicted-evidence') && e.verification.blocking.includes('contradicted-claim'));
  assert.equal(result.rounds[0].selected,'beta');
});
test('requireTestEvidence blocks candidates whose session shows no reproducible test run',async()=>{
  const ctx=await setup({alpha:'transcript-ok',verification:{requireTestEvidence:true}}); const result=await run(ctx);
  assert.equal(result.status,'completed');
  assert.equal(alpha(result).evaluation.verdict,'pass');
  const beta=result.rounds[0].candidates.find(c=>c.id==='beta');
  assert.equal(beta.evaluation.verdict,'fail'); assert.deepEqual(beta.evaluation.verification.blocking,['no-test-evidence']);
  assert.equal(result.rounds[0].selected,'alpha');
});
test('hygiene: an external dependency fails the candidate when the workflow forbids it',async()=>{
  const ctx=await setup({alpha:'external-dep',verification:{noExternalDependencies:true}}); const result=await run(ctx);
  assert.equal(alpha(result).evaluation.verdict,'fail'); assert.deepEqual(alpha(result).evaluation.verification.blocking,['external-dependency']);
  const lax=await setup({alpha:'external-dep'}); const r2=await run(lax);
  assert.equal(alpha(r2).evaluation.verdict,'pass');
});
test('reviewer observations with file:line evidence are validated, kept with the evaluation, fed to the evolver and listed for the main session',async()=>{
  const ctx=await setup({evaluator:'observe',evolver:'evolve-detail',rounds:2}); const result=await run(ctx);
  assert.equal(result.status,'completed');
  const e=alpha(result).evaluation;
  assert.equal(e.observations.length,2); assert.equal(e.verdict,'pass');
  const dirs=await readdir(path.join(ctx.output,'jobs'));
  const requests=await Promise.all(dirs.map(d=>readFile(path.join(ctx.output,'jobs',d,'request.json'),'utf8').then(JSON.parse)));
  const evolve=requests.find(r=>r.role==='evolve');
  assert.equal(evolve.round.results[0].observations.length,2); assert.ok(Array.isArray(evolve.round.results[0].verification));
  const summary=JSON.parse(await readFile(path.join(ctx.output,'summary.json'),'utf8'));
  const kinds=summary.mainToVerify.map(i=>i.kind);
  assert.ok(kinds.includes('observation'),'likely observation is listed');
  assert.equal(summary.mainToVerify.some(i=>i.kind==='observation' && i.severity==='certain'),false,'certain observations are not re-verification items');
  assert.ok(kinds.includes('verification-warning'),'no-test-evidence warning on the selected candidate is listed');
});
test('an out-of-range line reference is kept at file level with a warning; a missing file still blocks',async()=>{
  const ctx=await setup({evaluator:'bad-evidence-line'}); const result=await run(ctx);
  assert.equal(result.status,'completed');
  const e=alpha(result).evaluation;
  assert.deepEqual(e.findings[0].evidence,['unique.mjs']); assert.equal(e.findings[0].status,'pass');
  assert.ok(e.verification.items.some(i=>i.class==='warning:evidence-line-out-of-range' && i.detail.includes('unique.mjs:9999')));
  const obs=await setup({evaluator:'bad-observation-line'}); const r2=await run(obs);
  assert.equal(r2.status,'completed'); assert.equal(alpha(r2).evaluation.observations[0].line,undefined);
  const summary=JSON.parse(await readFile(path.join(obs.output,'summary.json'),'utf8'));
  assert.ok(summary.mainToVerify.some(i=>i.kind==='verification-warning' && i.class==='warning:evidence-line-out-of-range'));
  const missing=await setup({evaluator:'missing-evidence'}); const r3=await run(missing);
  assert.equal(r3.status,'blocked'); assert.equal(r3.failure.code,'invalid_evidence');
});
test('a check cited for a requirement it does not cover is dropped: PASS without other evidence becomes unknown, the run is not blocked',async()=>{
  const ctx=await setup({evaluator:'uncovered-check'}); const result=await run(ctx);
  assert.equal(result.status,'completed');
  const e=alpha(result).evaluation;
  const f=e.findings.find(x=>x.requirementId==='constraint-1');
  assert.equal(f.status,'unknown'); assert.deepEqual(f.evidence,[]);
  assert.equal(e.verdict,'unknown');
  // both candidates get the same fixture evaluator, so neither can be adopted; the baseline stays
  assert.deepEqual(result.rounds[0].candidates.map(c=>c.evaluation.verdict),['unknown','unknown']); assert.equal(result.rounds[0].selected,'baseline');
  assert.ok(e.verification.items.some(i=>i.class==='warning:uncovered-check-citation'));
  const withFile=await setup({evaluator:'uncovered-check-with-file'}); const r2=await run(withFile);
  const f2=alpha(r2).evaluation.findings.find(x=>x.requirementId==='constraint-1');
  assert.equal(f2.status,'pass'); assert.deepEqual(f2.evidence,['unique.mjs']); assert.equal(alpha(r2).evaluation.verdict,'pass');
});
test('a worker whose final reply was not JSON is resubmitted once on the same workspace; other blocks are not',async()=>{
  const ctx=await setup({alpha:'prose-then-json'}); const result=await run(ctx);
  assert.equal(result.status,'completed');
  const a=alpha(result); assert.equal(a.retried,1); assert.equal(a.evaluation.verdict,'pass');
  const implement=result.jobs.filter(j=>j.role==='implement');
  assert.equal(implement.length,3); assert.equal(implement.filter(j=>j.status==='blocked' && j.reason==='invalid_reply').length,1);
  const events=(await readFile(path.join(ctx.output,'events.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(events.some(e=>e.type==='job_resubmitted' && e.candidate==='alpha'));
  const dirs=await readdir(path.join(ctx.output,'jobs'));
  const retryRequest=(await Promise.all(dirs.map(d=>readFile(path.join(ctx.output,'jobs',d,'request.json'),'utf8').then(JSON.parse)))).find(r=>r.retry);
  assert.equal(retryRequest.retry.reason,'invalid_reply'); assert.equal(retryRequest.workspace,implement[0].workspace ?? retryRequest.workspace);
  const blocked=await setup({alpha:'blocked'}); const r2=await run(blocked);
  assert.equal(r2.status,'blocked'); assert.equal(r2.jobs.filter(j=>j.role==='implement').length,2);
});
test('a provider failure mid-run is resubmitted once; a second failure blocks the round',async()=>{
  const ctx=await setup({alpha:'provider-error-then-ok'}); const result=await run(ctx);
  assert.equal(result.status,'completed'); assert.equal(alpha(result).retried,1); assert.equal(alpha(result).evaluation.verdict,'pass');
  const events=(await readFile(path.join(ctx.output,'events.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(events.some(e=>e.type==='job_resubmitted' && e.reason==='provider_error'));
  const twice=await setup({alpha:'provider-error-twice'}); const r2=await run(twice);
  assert.equal(r2.status,'blocked'); assert.equal(r2.failure.code,'candidate_blocked');
  assert.equal(r2.jobs.filter(j=>j.role==='implement' && j.reason==='provider_error').length,2);
});
test('an observation that cites a file outside the artifact is kept as text with a warning, never a block',async()=>{
  const ctx=await setup({evaluator:'observation-outside'}); const result=await run(ctx);
  assert.equal(result.status,'completed');
  const e=alpha(result).evaluation;
  assert.equal(e.observations.length,2); assert.equal(e.observations[0].unverifiedRef,true); assert.equal(e.observations[0].file,'behavior-work-0.stdout');
  assert.equal(e.observations[1].unverifiedRef,undefined);
  assert.ok(e.verification.items.some(i=>i.class==='warning:observation-ref-not-in-workspace'));
  assert.equal(e.verdict,'pass');
});
test('a permission denial an implement worker reports does not block the candidate: it is kept on the record and listed first for the main session',async()=>{
  const ctx=await setup({alpha:'permission-block'}); const result=await run(ctx);
  assert.equal(result.status,'completed');
  const a=alpha(result);
  assert.deepEqual(a.permissionBlocks,[{tool:'bash',detail:'needs_authorization: fixture denial'}]);
  assert.equal(a.provenance,undefined); assert.equal(a.retried,0); assert.equal(a.evaluation.verdict,'pass');
  const beta=result.rounds[0].candidates.find(c=>c.id==='beta'); assert.equal(beta.permissionBlocks,undefined);
  const summary=JSON.parse(await readFile(path.join(ctx.output,'summary.json'),'utf8'));
  assert.equal(summary.counts.permissionBlocks,1);
  assert.equal(summary.mainToVerify[0].kind,'permission-block'); assert.equal(summary.mainToVerify[0].candidate,'alpha');
});
