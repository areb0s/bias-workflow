import path from 'node:path';
import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { validateConfig, validateVerification, validateEvolution, digest, bytesDigest, insist, allRequirements, reviewVerdict, parseEvidenceRef, median, better, withinRegressions } from './contracts.mjs';
import { findSessionFile, replayTranscript, replayFeedback } from './verify/replay.mjs';
import { hygiene } from './verify/hygiene.mjs';
import { tree, snapshot, assertTree, pinFiles, assertPins, noLinks, isInside, writeJson, readJson, ensureNewDirectory, createJournal, relativeFile } from './storage.mjs';
import { runProcess, parseReply, parallelMap, expandCommand, RESUBMITTABLE_CODES, APPROVAL_TIMEOUT_MS } from './process.mjs';
import { compactSummary } from './report.mjs';

export async function loadConfig(file) {
  await noLinks(path.resolve(file));
  const config=validateConfig(await readJson(file));
  return {config,configDir:path.dirname(path.resolve(file)),configFile:path.resolve(file)};
}
export async function runWorkflow({configFile,output,signal}) {
  const {config,configDir}=await loadConfig(configFile);
  const source=await realpath(path.resolve(configDir,config.source));
  await noLinks(path.resolve(configDir,config.source));
  const root=path.resolve(output);
  insist(!isInside(source,root) && !isInside(root,source), 'unsafe_output', 'Run output must be outside the source tree');
  await ensureNewDirectory(root);
  const journal=await createJournal(root);
  const start=performance.now(), runId=randomUUID(), rounds=[], jobs=[];
  let accepted=null, origin=null, spec=structuredClone(config.spec), lastSpec=spec, nextJob=0, nextEval=0, pins=[];
  const b=config.budget;
  const verification=validateVerification(config.verification);
  const BLOCKING=new Set(['contradicted-claim','contradicted-evidence','external-dependency','required-path-missing','no-test-evidence']);
  const metricsEmpty=()=>Object.fromEntries(config.objectives.map(o=>[o.metric,null]));
  async function guard() {
    insist(!signal?.aborted,'aborted','Workflow cancelled');
    await assertPins(pins);
    if(origin) insist((await tree(source,config.files,b.maxSnapshotBytes)).digest === origin.digest,'source_changed','Original selected source changed while running');
  }
  async function job(driver,role,workspace,payload) {
    await guard();
    const key=String(++nextJob).padStart(4,'0');
    const dir=path.join(root,'jobs',key); await mkdir(dir,{recursive:true});
    // The driver enforces its own overall/idle limits below the engine timeout (jobTimeoutMs) and
    // caps the idle limit at its overall limit, so the idle default is forwarded unchanged.
    const request={protocol:1,role,requestId:key,workspace,artifacts:dir,jobTimeoutMs:b.jobTimeoutMs,jobIdleTimeoutMs:b.jobIdleTimeoutMs ?? 600000,...payload};
    await writeJson(path.join(dir,'request.json'),request);
    await journal.record('job_started',{job:key,role,candidate:typeof request.candidate === 'string' ? request.candidate : null});
    // While the driver relays a permission ask (asks/X.ask.json without X.answer.json) the job limit
    // stands still; the driver itself fails the job after its approval limit.
    const asks=path.join(dir,'asks');
    const isPaused=()=>{ try { const names=new Set(readdirSync(asks)); for(const name of names) if(name.endsWith('.ask.json') && !names.has(name.slice(0,-'.ask.json'.length)+'.answer.json')) return true; } catch {} return false; };
    const result=await runProcess({command:expandCommand(driver.command,{configDir,workspace,artifacts:dir}),cwd:workspace,input:JSON.stringify(request),timeoutMs:b.jobTimeoutMs,maxOutputBytes:b.maxOutputBytes,signal,logPrefix:path.join(dir,'process'),isPaused,pausePollMs:250,maxPausedMs:APPROVAL_TIMEOUT_MS+120000});
    const record={job:key,role,pid:result.pid,status:result.status,reason:result.reason,error:result.error,startedAt:result.startedAt,endedAt:result.endedAt,elapsedMs:result.elapsedMs,exitCode:result.exitCode,usage:null};
    jobs.push(record);
    await writeJson(path.join(dir,'process.json'),record);
    try {
      const reply=parseReply(result,`${role}/${key}`);
      if (reply.usage && typeof reply.usage === 'object') record.usage=reply.usage;
      await writeJson(path.join(dir,'reply.json'),reply);
      await guard();
      // Provenance for the verification layer; not serialized with the reply.
      Object.defineProperty(reply,'job',{value:{key,dir,workspace},enumerable:false});
      return reply;
    } catch(error) {
      record.status='blocked'; record.reason=error.code ?? 'error';
      if(error && typeof error === 'object') error.jobDir=dir;
      throw error;
    } finally {
      await writeJson(path.join(dir,'terminal.json'),record);
      await journal.record('job_finished',record);
    }
  }
  // Verification layer: hygiene on the artifact, then replay of the producing job's transcript
  // in a disposable copy. `provenance` is the implement/integrate reply (with its job) or null.
  async function verify(artifact,dir,provenance) {
    const items=hygiene(artifact.path,{requiredPaths:verification.requiredPaths,noExternalDependencies:verification.noExternalDependencies});
    let replay=null, transcript='none';
    if(verification.replay && provenance?.job) {
      const sessionFile=findSessionFile(path.join(provenance.job.dir,'sessions'));
      if(!sessionFile) transcript='unavailable';
      else {
        transcript='replayed';
        const copy=path.join(dir,'replay-workspace');
        await snapshot(artifact.path,copy,undefined,b.maxSnapshotBytes);
        replay=replayTranscript({sessionFile,transcriptWorkspace:provenance.job.workspace,replayWorkspace:copy,commandsRun:provenance.commandsRun,maxReplayed:verification.maxReplayed,timeoutMs:verification.replayTimeoutMs});
        items.push(...replayFeedback(replay,{requireTestEvidence:verification.requireTestEvidence}));
      }
    }
    if(transcript==='unavailable') items.push(verification.requireTestEvidence ? {class:'no-test-evidence',detail:'the producing job left no session transcript, so no test run could be reproduced'} : {class:'warning:no-transcript',detail:'the producing job left no session transcript; nothing was replayed, so the trusted checks and the review are the only evidence'});
    const blocking=items.filter(i=>BLOCKING.has(i.class)).map(i=>i.class);
    return {transcript,sessionFile:replay?.sessionFile ?? null,replay:replay ? {summary:replay.summary,claims:replay.claims,evidence:replay.evidence} : null,items,blocking};
  }
  async function evaluate(artifact,activeSpec,provenance=null) {
    await guard(); await assertTree(artifact.path,artifact.digest,b.maxSnapshotBytes);
    const label='e'+String(++nextEval).padStart(4,'0');
    const dir=path.join(root,'evaluations',label); await mkdir(dir,{recursive:true});
    const workspace=path.join(dir,'workspace');
    const manifest=await snapshot(artifact.path,workspace,undefined,b.maxSnapshotBytes);
    const checkResults=[]; const metrics=metricsEmpty();
    await journal.record('evaluation_started',{evaluation:label,specDigest:digest(activeSpec),snapshotDigest:artifact.digest});
    const verified=await verify(artifact,dir,provenance);
    await writeJson(path.join(dir,'verification.json'),verified);
    await assertTree(artifact.path,artifact.digest,b.maxSnapshotBytes);
    // Candidate execution has finished before measurements. Checks are serial across artifacts
    // to avoid comparing one candidate under another candidate's CPU contention.
    for (const check of config.checks) {
      const samples=[]; const observations=[]; let passed=true;
      for(let repeat=0;repeat<b.measurementRepeats;repeat++) {
        await guard();
        const prefix=path.join(dir,`${check.id}-${repeat}`);
        const result=await runProcess({command:expandCommand(check.command,{configDir,workspace,artifacts:dir}),cwd:workspace,input:JSON.stringify({protocol:1,workspace,spec:activeSpec,specDigest:digest(activeSpec),snapshotDigest:artifact.digest}),timeoutMs:b.jobTimeoutMs,maxOutputBytes:b.maxOutputBytes,signal,logPrefix:prefix});
        const {stdout,stderr,...processEvidence}=result;
        await writeJson(prefix+'.process.json',processEvidence);
        const observation=parseReply(result,`check/${check.id}`);
        insist(typeof observation.passed === 'boolean','invalid_measurement','Checker must explicitly return passed');
        insist(observation.metrics && check.metrics.every(k=>Number.isFinite(observation.metrics[k])),'invalid_measurement','Missing/nonfinite required metrics');
        insist(Object.keys(observation.metrics).every(k=>check.metrics.includes(k)),'invalid_measurement','Unexpected metric producer');
        passed &&= observation.passed;
        samples.push(observation.metrics);
        observations.push({repeat,passed:observation.passed,metrics:observation.metrics,elapsedMs:result.elapsedMs,evidence:path.relative(root,prefix+'.stdout').split(path.sep).join('/')});
        await assertTree(workspace,manifest.digest,b.maxSnapshotBytes);
        await guard();
      }
      for(const metric of check.metrics) metrics[metric]=median(samples.map(s=>s[metric]));
      checkResults.push({id:check.id,covers:check.covers,passed,observations});
    }
    const reply=await job(config.evaluator,'evaluate',workspace,{spec:activeSpec,specDigest:digest(activeSpec),snapshotDigest:artifact.digest,evidenceRoot:root,measurements:{metrics,checks:checkResults},requirements:allRequirements(activeSpec)});
    const reviewed=reviewVerdict(reply,activeSpec,artifact.digest);
    const files=new Set(manifest.files.map(f=>f.path));
    // File references: a missing file is fabricated evidence and blocks. A line beyond the end of an
    // existing file is a reviewer slip (seen with Sonnet in the pricing E2E); the reference is kept at
    // file level and reported as a warning so the main session knows the line was wrong.
    const lineCounts=new Map();
    const fileRef=async (value,label)=>{
      const ref=parseEvidenceRef(value);
      relativeFile(ref.file);
      insist(files.has(ref.file),'invalid_evidence',`Missing reviewer ${label}: ${ref.file}`);
      if(ref.line!==null) {
        if(!lineCounts.has(ref.file)) lineCounts.set(ref.file,(await readFile(path.join(workspace,...ref.file.split('/')),'utf8')).split('\n').length);
        if(ref.line>lineCounts.get(ref.file)) { verified.items.push({class:'warning:evidence-line-out-of-range',detail:`reviewer ${label} ${value} points past the end of the file (${lineCounts.get(ref.file)} lines); kept as a file-level reference`}); return ref.file; }
      }
      return value;
    };
    // Check citations: a passing check proves only the requirements it covers. A citation outside
    // that coverage is not fabrication (the check exists and passed), so it is dropped rather than
    // blocking the run; a PASS left without evidence becomes unknown, and a verdict resting on it
    // becomes unknown too. Unknown checks and failed checks cited as proof still block.
    let downgraded=0;
    for(const finding of reply.findings) {
      const kept=[];
      for(const evidence of finding.evidence) {
        if(evidence.startsWith('check:')) {
          const check=checkResults.find(c=>c.id===evidence.slice(6));
          insist(check,'invalid_evidence',`Unknown check cited as evidence: ${evidence}`);
          if(finding.status==='pass') {
            insist(check.passed,'invalid_evidence','A failed check cannot prove a requirement');
            if(!check.covers.includes(finding.requirementId)) { verified.items.push({class:'warning:uncovered-check-citation',detail:`finding ${finding.requirementId} cited check:${check.id}, which covers ${check.covers.join(', ')}; the citation was dropped`}); continue; }
          }
          kept.push(evidence);
        } else kept.push(await fileRef(evidence,'evidence'));
      }
      if(finding.status==='pass' && kept.length===0) { finding.status='unknown'; finding.reason=`${finding.reason} [engine: the only evidence was a check that does not cover this requirement]`; downgraded++; }
      finding.evidence=kept;
    }
    let reviewedVerdict=reviewed;
    if(downgraded>0 && reviewedVerdict==='pass') reviewedVerdict='unknown';
    // Observations never decide the verdict, so a reference outside the workspace copy (e.g. a check
    // output file, seen with Sonnet citing held-out-0.stdout) is kept as text and flagged, not blocked.
    const observations=reply.observations ?? [];
    for(const o of observations) {
      let inWorkspace=false;
      try { relativeFile(o.file); inWorkspace=files.has(o.file); } catch { inWorkspace=false; }
      if(!inWorkspace) { o.unverifiedRef=true; verified.items.push({class:'warning:observation-ref-not-in-workspace',detail:`observation cites ${o.file}${o.line ? ':'+o.line : ''}, which is not a file of the evaluated artifact; kept as text`}); continue; }
      const kept=await fileRef(o.line ? `${o.file}:${o.line}` : o.file,'observation'); if(o.line && kept===o.file) delete o.line;
    }
    await assertTree(workspace,manifest.digest,b.maxSnapshotBytes);
    await assertTree(artifact.path,artifact.digest,b.maxSnapshotBytes);
    const verdict=checkResults.some(c=>!c.passed) || reviewedVerdict==='fail' || verified.blocking.length>0 ? 'fail' : reviewedVerdict;
    const result={evaluation:label,specDigest:digest(activeSpec),snapshotDigest:artifact.digest,verdict,metrics,checks:checkResults,findings:reply.findings,observations,verification:verified,evidence:path.relative(root,path.join(dir,'result.json')).split(path.sep).join('/')};
    await writeJson(path.join(dir,'result.json'),result);
    await journal.record('evaluation_finished',{evaluation:label,verdict,metrics});
    return result;
  }
  async function evolve(current,round) {
    const workspace=path.join(root,`evolution-${round.number}`);
    await snapshot(accepted.path,workspace,undefined,b.maxSnapshotBytes);
    const proposalReply=await job(config.evolver,'evolve',workspace,{spec:current,specDigest:digest(current),round:{number:round.number,adopted:round.adopted,results:round.candidates.map(c=>({verdict:c.evaluation.verdict,metrics:c.evaluation.metrics,findings:c.evaluation.findings,observations:c.evaluation.observations,verification:c.evaluation.verification.items}))}});
    await assertTree(workspace,accepted.digest,b.maxSnapshotBytes);
    if(proposalReply.noChange === true) return {status:'unchanged'};
    const proposal=proposalReply.proposal;
    validateEvolution(current,proposal);
    // Fresh process, separate from the proposer and every implementer.
    const review=await job(config.specReviewer,'review-spec',workspace,{current,proposal,currentSpecDigest:digest(current),proposedSpecDigest:digest(proposal)});
    await assertTree(workspace,accepted.digest,b.maxSnapshotBytes);
    insist(review.currentSpecDigest===digest(current) && review.proposedSpecDigest===digest(proposal),'stale_review','Specification review bindings mismatch');
    insist(['pass','fail','unknown'].includes(review.verdict) && typeof review.reason==='string' && review.reason.trim().length>0,'invalid_review','Specification review needs a verdict and reason');
    const allowed=review.verdict==='pass' && review.corePreserved===true && review.criteriaWeakened===false && review.unjustifiedConstraints===false;
    if(!allowed) return {status:'rejected',verdict:review.verdict,reason:review.reason};
    await writeJson(path.join(root,'specs',`${proposal.version}-${digest(proposal)}.json`),proposal);
    await journal.record('spec_evolved',{from:digest(current),to:digest(proposal),version:proposal.version});
    return {status:'accepted',spec:proposal};
  }
  async function execute() {
    await mkdir(path.join(root,'specs'));
    pins=await pinFiles([path.resolve(configFile),...config.checks.flatMap(c=>c.verifierFiles)],configDir);
    insist(digest(await readJson(configFile))===digest(config),'source_changed','Configuration changed during startup');
    for(const pin of pins) insist(!isInside(source,pin.path),'unsafe_verifier','Checker files/config must be outside mutable source');
    await mkdir(path.join(root,'inputs'));
    for(let i=0;i<pins.length;i++) {
      const pin=pins[i], body=await readFile(pin.path);
      insist(bytesDigest(body)===pin.hash,'verifier_changed','Trusted input changed while archiving');
      pin.archived=`inputs/${i}-${path.basename(pin.path).replace(/[^a-z0-9._-]/gi,'_')}`;
      await writeFile(path.join(root,pin.archived),body,{flag:'wx'});
    }
    await writeJson(path.join(root,'config.json'),config);
    await writeJson(path.join(root,'run.json'),{schemaVersion:1,runId,configDigest:digest(config),source,configFile:path.resolve(configFile),budget:b,pins,securityBoundary:'working copies, not an OS sandbox'});
    await writeJson(path.join(root,'specs',`${spec.version}-${digest(spec)}.json`),spec);
    const original=await snapshot(source,path.join(root,'origin'),config.files,b.maxSnapshotBytes);
    origin={path:path.join(root,'origin'),digest:original.digest}; accepted={...origin,specDigest:null,verdict:'unknown'};
    await journal.record('run_started',{runId,specDigest:digest(spec),originDigest:origin.digest});
    for(let number=1;number<=b.rounds;number++) {
      await guard(); lastSpec=spec;
      const roundDir=path.join(root,`round-${number}`); await mkdir(roundDir);
      const round={number,specDigest:digest(spec),baseline:null,origin:null,candidates:[],integration:null,adopted:false,evolution:null};
      rounds.push(round);
      await journal.record('round_started',{number,specDigest:round.specDigest});
      const settled=await parallelMap(config.candidates,b.concurrency,async candidate=>{
        const workspace=path.join(roundDir,candidate.id);
        await snapshot(accepted.path,workspace,undefined,b.maxSnapshotBytes);
        const payload={spec,specDigest:digest(spec),objectives:config.objectives,baselineDigest:accepted.digest,candidate:candidate.id};
        let reply, retried=0;
        try { reply=await job(candidate.driver,'implement',workspace,payload); }
        catch(error) {
          // One continuation on the same workspace when the worker's final reply was not a JSON object,
          // the model/provider failed mid-run, or the driver stopped Pi for idling or exceeding its job
          // limit (none is a permission or harness failure). When the failed job left a Pi session, the
          // continuation forks it (continueFrom) so the model keeps its context; otherwise it is a fresh
          // retry. The files stay as the first process left them. A second failure blocks the candidate.
          if(!RESUBMITTABLE_CODES.includes(error.code)) throw error;
          retried=1;
          const detail=String(error.message ?? '').slice(0,300);
          const sessionFile=error.jobDir ? findSessionFile(path.join(error.jobDir,'sessions')) : null;
          const continueFrom=sessionFile ? path.resolve(sessionFile) : null;
          await journal.record('job_resubmitted',{candidate:candidate.id,reason:error.code,detail,continueFrom});
          const retryPayload=continueFrom
            ? {...payload,continueFrom,retry:{attempt:1,reason:error.code,detail,instruction:'Continue the forked session: finish the remaining work and return the final JSON reply object.'}}
            : {...payload,retry:{attempt:1,reason:error.code,detail}};
          reply=await job(candidate.driver,'implement',workspace,retryPayload);
        }
        const manifest=await tree(workspace,undefined,b.maxSnapshotBytes);
        // Seal by copy after process completion; subsequent reviews get another isolated copy.
        const artifactPath=path.join(roundDir,candidate.id+'-artifact');
        await snapshot(workspace,artifactPath,undefined,b.maxSnapshotBytes);
        return {id:candidate.id,retried,...(Array.isArray(reply.permissionBlocks) && reply.permissionBlocks.length ? {permissionBlocks:reply.permissionBlocks} : {}),artifact:{path:artifactPath,digest:manifest.digest},provenance:reply};
      });
      const failures=settled.filter(r=>r.status==='rejected');
      if(failures.length) {
        round.failures=failures.map(r=>({code:r.reason.code ?? 'error',message:r.reason.message}));
        insist(false,'candidate_blocked','Candidate infrastructure failed; no partial winner is accepted. See round failures and job evidence.');
      }
      await assertTree(accepted.path,accepted.digest,b.maxSnapshotBytes);
      round.baseline=await evaluate(accepted,spec);
      round.origin=accepted.digest === origin.digest ? round.baseline : await evaluate(origin,spec);
      insist(round.baseline.verdict!=='unknown' && round.origin.verdict!=='unknown','baseline_unknown','Unknown baseline/original cannot certify improvement');
      accepted={...accepted,specDigest:digest(spec),verdict:round.baseline.verdict};
      for(const item of settled) {
        const candidate=item.value;
        candidate.evaluation=await evaluate(candidate.artifact,spec,candidate.provenance);
        delete candidate.provenance;
        round.candidates.push(candidate);
      }
      let winner={artifact:accepted,evaluation:round.baseline,id:'baseline'};
      for(const candidate of round.candidates) {
        if(withinRegressions(candidate.evaluation,round.origin,config.objectives) && better(candidate.evaluation,round.baseline,config.objectives) && better(candidate.evaluation,winner.evaluation,config.objectives)) winner=candidate;
      }
      const feasible=round.candidates.filter(c=>c.evaluation.verdict==='pass');
      if(config.integrator && winner.id!=='baseline' && feasible.length>1) {
        const workspace=path.join(roundDir,'integration'); await snapshot(winner.artifact.path,workspace,undefined,b.maxSnapshotBytes);
        const donors=feasible.filter(c=>c.id!==winner.id).map(c=>({path:c.artifact.path,snapshotDigest:c.artifact.digest,metrics:c.evaluation.metrics}));
        const integration=await job(config.integrator,'integrate',workspace,{spec,specDigest:digest(spec),base:{snapshotDigest:winner.artifact.digest,metrics:winner.evaluation.metrics},donors,objectives:config.objectives});
        // Donors and selected base must remain intact even if the integrator reports no change.
        for(const c of feasible) await assertTree(c.artifact.path,c.artifact.digest,b.maxSnapshotBytes);
        const manifest=await tree(workspace,undefined,b.maxSnapshotBytes);
        if(integration.noChange === true) {
          insist(manifest.digest===winner.artifact.digest,'false_no_change','Integrator changed files while claiming noChange');
          round.integration={status:'unchanged'};
        } else {
          const artifact={path:workspace,digest:manifest.digest};
          const evaluation=await evaluate(artifact,spec,integration);
          const take=better(evaluation,winner.evaluation,config.objectives) && withinRegressions(evaluation,round.baseline,config.objectives) && withinRegressions(evaluation,round.origin,config.objectives);
          round.integration={status:take?'accepted':'rejected',artifact,evaluation};
          if(take) winner={id:'integration',artifact,evaluation};
        }
      }
      await guard(); await assertTree(origin.path,origin.digest,b.maxSnapshotBytes);
      await assertTree(winner.artifact.path,winner.artifact.digest,b.maxSnapshotBytes);
      if(winner.id!=='baseline' && winner.artifact.digest!==accepted.digest) {
        const target=path.join(root,`accepted-${number}`);
        const manifest=await snapshot(winner.artifact.path,target,undefined,b.maxSnapshotBytes);
        // Adoption never merges into the user's source or changes a branch/index.
        accepted={path:target,digest:manifest.digest,specDigest:digest(spec),verdict:winner.evaluation.verdict}; round.adopted=true;
        await writeJson(path.join(root,`adoption-${number}.json`),{specDigest:digest(spec),snapshotDigest:accepted.digest,path:target,evaluation:winner.evaluation.evidence,selected:winner.id});
        await journal.record('adopted',{number,specDigest:digest(spec),snapshotDigest:accepted.digest,selected:winner.id});
      }
      round.selected=winner.id;
      round.accepted={...accepted,verdict:winner.evaluation.verdict,evidence:winner.evaluation.evidence};
      if(config.evolver && number<b.rounds) {
        round.evolution=await evolve(spec,round);
        if(round.evolution.status==='accepted') spec=round.evolution.spec;
      }
      await writeJson(path.join(roundDir,'result.json'),round);
      await journal.record('round_finished',{number,adopted:round.adopted,selected:round.selected});
      if(!round.adopted && round.evolution?.status!=='accepted') break;
    }
    await guard(); await assertTree(accepted.path,accepted.digest,b.maxSnapshotBytes);
    return 'completed';
  }
  let status='blocked', failure=null;
  try { status=await execute(); }
  catch(error) {
    failure={code:error.code ?? 'internal_error',message:error.message};
    await journal.record('run_blocked',failure);
  }
  if(accepted) accepted={...accepted,integrity:status==='completed'?'verified':'unverified'};
  const artifactVerdict=status==='completed' ? accepted?.verdict ?? 'unknown' : 'unknown';
  const result={schemaVersion:1,runId,status,failure,artifactVerdict,specDigest:digest(lastSpec),accepted,original:origin,rounds,jobs,measurements:{elapsedMs:performance.now()-start,driverUsage:jobs.map(j=>({job:j.job,usage:j.usage})),mainContextTokens:null},note:'No automatic application to the original source. Missing usage is unknown, not zero.'};
  try {
    await writeJson(path.join(root,'result.json'),result);
    await writeJson(path.join(root,'summary.json'),compactSummary(result));
    await journal.record('run_finished',{status});
  } finally { await journal.close(); }
  return result;
}
