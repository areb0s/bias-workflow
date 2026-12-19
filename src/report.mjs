// A transport summary, never a substitute for bound contracts and raw evidence.
export const SUMMARY_LIMIT_BYTES=16384;
export function compactSummary(result) {
  const candidates=result.rounds.flatMap(r=>r.candidates);
  const issues=candidates.flatMap(c=>c.evaluation.findings.filter(f=>f.status!=='pass'));
  // Tool calls the permission system denied while a candidate was implementing (every candidate, not
  // only the selected one): the worker went on without them, so the main session checks what they were.
  const text=(value,limit)=>String(value ?? '').slice(0,limit);
  const permissionBlocks=result.rounds.flatMap(r=>r.candidates.flatMap(c=>(Array.isArray(c.permissionBlocks) ? c.permissionBlocks : []).map(b=>({kind:'permission-block',round:r.number,candidate:c.id,tool:text(b?.tool,80),note:text(b?.detail,200)}))));
  const counts={rounds:result.rounds.length,adoptions:result.rounds.filter(r=>r.adopted).length,candidates:candidates.length,failedCandidates:candidates.filter(c=>c.evaluation.verdict==='fail').length,unknownCandidates:candidates.filter(c=>c.evaluation.verdict==='unknown').length,unknownFindings:issues.filter(f=>f.status==='unknown').length,infrastructureFailures:result.rounds.flatMap(r=>r.failures ?? []).length,permissionBlocks:permissionBlocks.length};
  // What the main session should verify itself: unresolved findings and non-certain observations on
  // the result that was selected, plus verification warnings. Bounded; full detail is in result.json.
  const selectedEvaluations=result.rounds.map(r=>r.selected==='integration' ? r.integration?.evaluation : r.candidates.find(c=>c.id===r.selected)?.evaluation).filter(Boolean);
  const mainToVerify=[...permissionBlocks.slice(0,4),...selectedEvaluations.flatMap(e=>[
    ...e.findings.filter(f=>f.status==='unknown').map(f=>({kind:'unknown-finding',evaluation:e.evaluation,requirementId:f.requirementId,note:f.reason.slice(0,200)})),
    ...(e.observations ?? []).filter(o=>o.severity!=='certain').map(o=>({kind:'observation',evaluation:e.evaluation,file:o.line ? `${o.file}:${o.line}` : o.file,severity:o.severity,note:o.note.slice(0,200)})),
    ...(e.verification?.items ?? []).filter(i=>i.class.startsWith('warning:')).map(i=>({kind:'verification-warning',evaluation:e.evaluation,class:i.class,note:i.detail.slice(0,200)})),
  ])].slice(0,12);
  const summary={status:result.status,failure:result.failure ? {code:result.failure.code,message:result.failure.message.slice(0,400)} : null,artifactVerdict:result.artifactVerdict,runId:result.runId,specDigest:result.specDigest,accepted:result.accepted,counts,rounds:result.rounds.slice(-2).map(r=>({number:r.number,adopted:r.adopted,selected:r.selected ?? null,verdict:r.accepted?.verdict ?? 'unknown',candidates:r.candidates.map(c=>({id:c.id,verdict:c.evaluation.verdict,metrics:c.evaluation.metrics,issueCount:c.evaluation.findings.filter(f=>f.status!=='pass').length,issues:c.evaluation.findings.filter(f=>f.status!=='pass').slice(0,1).map(f=>({requirementId:f.requirementId,status:f.status,reason:f.reason.slice(0,160)}))})),failures:(r.failures ?? []).slice(0,4).map(f=>({code:f.code,message:f.message.slice(0,160)})),integration:r.integration ? {status:r.integration.status,verdict:r.integration.evaluation?.verdict ?? null} : null,evolution:r.evolution ? {status:r.evolution.status,verdict:r.evolution.verdict ?? null,reason:r.evolution.reason?.slice(0,240) ?? null} : null})),mainToVerify,evidence:'result.json',elapsedMs:result.measurements.elapsedMs,mainContextTokens:null,truncated:result.rounds.length>2 || issues.length>0};
  const size=()=>Buffer.byteLength(JSON.stringify(summary,null,2)+'\n');
  if(size()>SUMMARY_LIMIT_BYTES) { for(const r of summary.rounds) for(const c of r.candidates) {delete c.metrics;delete c.issues;} summary.truncated=true; }
  if(size()>SUMMARY_LIMIT_BYTES) { summary.mainToVerify=mainToVerify.slice(0,4); summary.truncated=true; }
  if(size()>SUMMARY_LIMIT_BYTES) {summary.rounds=[];summary.accepted=result.accepted ? {digest:result.accepted.digest,specDigest:result.accepted.specDigest,verdict:result.accepted.verdict,integrity:result.accepted.integrity} : null;summary.truncated=true;}
  return summary;
}
