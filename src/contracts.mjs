import { createHash } from 'node:crypto';
import { agreementProblem } from './agreement.mjs';

export class WorkflowError extends Error {
  constructor(code, message) { super(message); this.name = 'WorkflowError'; this.code = code; }
}
export function insist(ok, code, message) { if (!ok) throw new WorkflowError(code, message); }
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
export const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
export const bytesDigest = value => createHash('sha256').update(value).digest('hex');
const id = x => typeof x === 'string' && /^[a-z][a-z0-9_-]{0,63}$/i.test(x);
const text = x => typeof x === 'string' && x.trim().length > 0 && x.length <= 16000;
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const unique = xs => new Set(xs).size === xs.length;
function keys(value, allowed, label) {
  insist(object(value) && Object.keys(value).every(k => allowed.includes(k)), 'invalid_contract', `${label}: unknown fields or non-object`);
}
function command(value, label) {
  keys(value, ['command'], label);
  insist(Array.isArray(value.command) && value.command.length > 0 && value.command.every(x => typeof x === 'string' && !x.includes('\0')), 'invalid_contract', `${label}: command must be an argv array`);
  insist(value.command[0].length > 0, 'invalid_contract', `${label}: missing executable`);
}
function requirements(items, label) {
  insist(Array.isArray(items) && items.every(x => object(x) && id(x.id) && text(x.text)) && unique(items.map(x => x.id)), 'invalid_spec', `${label}: unique id/text required`);
  for (const item of items) keys(item, ['id', 'text'], label);
}
export function validateSpec(spec) {
  keys(spec, ['version', 'parentDigest', 'core', 'details'], 'spec');
  insist(Number.isSafeInteger(spec.version) && spec.version > 0, 'invalid_spec', 'Positive spec version required');
  insist(spec.parentDigest === null || /^[a-f0-9]{64}$/.test(spec.parentDigest), 'invalid_spec', 'Invalid parentDigest');
  keys(spec.core, ['intent', 'constraints', 'requirements', 'decisions', 'facts', 'assumptions'], 'spec.core');
  insist(text(spec.core.intent) && Array.isArray(spec.core.constraints) && spec.core.constraints.every(text), 'invalid_spec', 'Intent/constraints required');
  // Concretization record, frozen with the core and approved with it. Decisions are the user's
  // answers verbatim; facts are checked current behavior with file[:line] evidence; assumptions are
  // unconfirmed and non-binding. All three are optional so earlier configs stay valid.
  const { decisions = [], facts = [], assumptions = [] } = spec.core;
  insist(Array.isArray(decisions) && decisions.every(d => object(d) && text(d.question) && text(d.answer)), 'invalid_spec', 'core.decisions: {question, answer} text pairs required');
  for (const d of decisions) keys(d, ['question', 'answer'], 'core.decisions');
  insist(Array.isArray(facts) && facts.every(f => object(f) && text(f.statement) && Array.isArray(f.evidence) && f.evidence.length > 0 && f.evidence.every(e => text(e) && /^[^\0:]+(?::[1-9]\d*)?$/.test(e))), 'invalid_spec', 'core.facts: {statement, evidence[file[:line]]} with at least one evidence item required');
  for (const f of facts) keys(f, ['statement', 'evidence'], 'core.facts');
  insist(Array.isArray(assumptions) && assumptions.every(text), 'invalid_spec', 'core.assumptions: text items required');
  requirements(spec.core.requirements, 'core.requirements');
  insist(spec.core.requirements.length > 0, 'invalid_spec', 'At least one mandatory requirement required');
  requirements(spec.details, 'details');
  insist(unique(allRequirements(spec).map(x => x.id)), 'invalid_spec', 'Requirement IDs must be globally unique');
  return spec;
}
export const allRequirements = spec => [...spec.core.requirements, ...spec.core.constraints.map((text,i)=>({id:`constraint-${i+1}`,text})), ...spec.details];
export function validateEvolution(current, proposal) {
  validateSpec(proposal);
  insist(proposal.version === current.version + 1 && proposal.parentDigest === digest(current), 'stale_spec', 'Evolution must reference the exact current spec');
  insist(digest(proposal.core) === digest(current.core), 'core_change', 'Core intent, mandatory requirements and constraints cannot evolve automatically');
  insist(digest(proposal.details) !== digest(current.details), 'empty_evolution', 'No specification change');
  // Detailed requirements can be clarified/replaced only after independent review.
  return proposal;
}
// Verification layer (ported from the gate loop): transcript replay, hygiene, test-evidence requirement.
// Contradictions between a worker's session and its delivery always block; requiring reproducible
// test evidence is opt-in because non-Pi drivers (and the fixtures) have no transcript.
export const DEFAULT_VERIFICATION = Object.freeze({ replay: true, requireTestEvidence: false, noExternalDependencies: false, requiredPaths: [], maxReplayed: 12, replayTimeoutMs: 120000 });
export function validateVerification(value) {
  if (value === undefined) return { ...DEFAULT_VERIFICATION };
  keys(value, ['replay', 'requireTestEvidence', 'noExternalDependencies', 'requiredPaths', 'maxReplayed', 'replayTimeoutMs'], 'verification');
  const out = { ...DEFAULT_VERIFICATION, ...value };
  for (const k of ['replay', 'requireTestEvidence', 'noExternalDependencies']) insist(typeof out[k] === 'boolean', 'invalid_contract', `verification.${k} must be a boolean`);
  insist(Array.isArray(out.requiredPaths) && out.requiredPaths.every(p => typeof p === 'string' && /^[^\\:\0]+$/.test(p) && !p.split('/').some(x => x === '' || x === '.' || x === '..')), 'invalid_contract', 'verification.requiredPaths must be portable relative paths');
  insist(Number.isSafeInteger(out.maxReplayed) && out.maxReplayed >= 1 && out.maxReplayed <= 32, 'invalid_contract', 'verification.maxReplayed must be 1..32');
  insist(Number.isSafeInteger(out.replayTimeoutMs) && out.replayTimeoutMs >= 1000 && out.replayTimeoutMs <= 600000, 'invalid_contract', 'verification.replayTimeoutMs must be 1000..600000');
  insist(!out.requireTestEvidence || out.replay, 'invalid_contract', 'verification.requireTestEvidence needs verification.replay');
  return out;
}
export function validateConfig(config) {
  keys(config, ['schemaVersion', 'source', 'files', 'spec', 'checks', 'objectives', 'candidates', 'evaluator', 'integrator', 'evolver', 'specReviewer', 'budget', 'verification', 'agreement'], 'config');
  validateVerification(config.verification);
  insist(config.schemaVersion === 1 && text(config.source), 'invalid_contract', 'schemaVersion 1 and source required');
  insist(Array.isArray(config.files) && config.files.length > 0 && config.files.every(text) && unique(config.files), 'invalid_contract', 'Explicit unique source file/directory allowlist required');
  validateSpec(config.spec);
  insist(Array.isArray(config.checks) && config.checks.length > 0, 'invalid_contract', 'Trusted checks required');
  for (const check of config.checks) {
    keys(check, ['id', 'command', 'covers', 'metrics', 'verifierFiles'], 'check');
    insist(id(check.id), 'invalid_contract', 'Invalid check ID');
    command({command: check.command}, 'check');
    // A trusted check may cover core requirements and detail requirements (not the derived constraint-N
    // items). Every core requirement still needs at least one check (enforced below).
    const coverable = [...config.spec.core.requirements, ...config.spec.details].map(r => r.id);
    insist(Array.isArray(check.covers) && check.covers.length > 0 && check.covers.every(x => coverable.includes(x)), 'invalid_contract', 'Check coverage must name core or detail requirements');
    insist(Array.isArray(check.metrics) && check.metrics.every(id) && unique(check.metrics), 'invalid_contract', 'Check metrics must be unique IDs');
    insist(Array.isArray(check.verifierFiles) && check.verifierFiles.length > 0 && check.verifierFiles.every(text), 'invalid_contract', 'Pin checker scripts/fixtures using verifierFiles');
  }
  insist(unique(config.checks.map(x => x.id)), 'invalid_contract', 'Duplicate check ID');
  insist(config.spec.core.requirements.every(r => config.checks.some(c => c.covers.includes(r.id))), 'invalid_contract', 'Every mandatory requirement needs a trusted check mapping');
  const metrics = config.checks.flatMap(c => c.metrics);
  insist(unique(metrics), 'invalid_contract', 'A metric must have exactly one producer');
  insist(Array.isArray(config.objectives) && config.objectives.length > 0, 'invalid_contract', 'Ordered performance objectives required');
  for (const o of config.objectives) {
    keys(o, ['metric', 'direction', 'minImprovement', 'maxRegression', 'unit'], 'objective');
    insist(metrics.includes(o.metric) && ['min', 'max'].includes(o.direction) && text(o.unit), 'invalid_contract', 'Objective metric/direction/unit invalid');
    insist(Number.isFinite(o.minImprovement) && o.minImprovement > 0 && Number.isFinite(o.maxRegression) && o.maxRegression >= 0, 'invalid_contract', 'Use explicit positive absolute improvement and nonnegative regression thresholds');
  }
  insist(unique(config.objectives.map(o => o.metric)), 'invalid_contract', 'Duplicate objective');
  insist(Array.isArray(config.candidates) && config.candidates.length >= 2, 'invalid_contract', 'At least two parallel candidates required');
  for (const c of config.candidates) {
    keys(c, ['id', 'driver'], 'candidate');
    insist(id(c.id) && !['baseline', 'origin', 'integration'].includes(c.id), 'invalid_contract', 'Invalid/reserved candidate ID');
    command(c.driver, 'candidate driver');
  }
  insist(unique(config.candidates.map(c => c.id)), 'invalid_contract', 'Duplicate candidate ID');
  command(config.evaluator, 'evaluator');
  for (const k of ['integrator', 'evolver', 'specReviewer']) if (config[k] !== undefined) command(config[k], k);
  insist(Boolean(config.evolver) === Boolean(config.specReviewer), 'invalid_contract', 'Evolution requires a separate specification reviewer');
  keys(config.budget, ['rounds', 'concurrency', 'jobTimeoutMs', 'maxOutputBytes', 'measurementRepeats', 'maxSnapshotBytes', 'jobIdleTimeoutMs'], 'budget');
  const limits = {rounds:[1,20], concurrency:[2,16], jobTimeoutMs:[10,3600000], maxOutputBytes:[1024,67108864], measurementRepeats:[1,31], maxSnapshotBytes:[1024,1073741824]};
  for (const [key,[min,max]] of Object.entries(limits)) insist(Number.isSafeInteger(config.budget[key]) && config.budget[key] >= min && config.budget[key] <= max, 'invalid_contract', `budget.${key} must be ${min}..${max}`);
  // Optional: a driver job with no Pi output event for this long is stopped (default 600000 in the engine).
  if (config.budget.jobIdleTimeoutMs !== undefined) insist(Number.isSafeInteger(config.budget.jobIdleTimeoutMs) && config.budget.jobIdleTimeoutMs >= 10 && config.budget.jobIdleTimeoutMs <= 3600000, 'invalid_contract', 'budget.jobIdleTimeoutMs must be 10..3600000');
  insist(config.candidates.length <= 16, 'invalid_contract', 'At most 16 candidates');
  // Optional: the approval page the user reads before a run (see agreement.mjs). The engine itself
  // never reads it; it is checked here so that a page that hides a requirement cannot be approved.
  if (config.agreement !== undefined) { const problem = agreementProblem(config); insist(problem === null, 'invalid_agreement', problem); }
  return config;
}
export function reviewVerdict(reply, spec, snapshotDigest) {
  insist(object(reply) && reply.status === 'completed', 'review_blocked', reply?.reason || 'Reviewer did not complete');
  insist(reply.specDigest === digest(spec) && reply.snapshotDigest === snapshotDigest, 'stale_review', 'Reviewer bindings do not match evaluated spec and artifact');
  insist(['pass','fail','unknown'].includes(reply.verdict), 'invalid_review', 'Invalid reviewer verdict');
  insist(Array.isArray(reply.findings), 'invalid_review', 'Missing per-requirement findings');
  const expected = allRequirements(spec).map(r => r.id);
  insist(reply.findings.length === expected.length && unique(reply.findings.map(f => f.requirementId)) && reply.findings.every(f => expected.includes(f.requirementId)), 'invalid_review', 'Every requirement must be reviewed exactly once');
  for (const f of reply.findings) insist(['pass','fail','unknown'].includes(f.status) && text(f.reason) && Array.isArray(f.evidence) && (f.status !== 'pass' || f.evidence.length > 0) && f.evidence.every(text), 'invalid_review', 'PASS requires concrete file evidence and a reason');
  if (reply.verdict === 'pass') insist(reply.findings.every(f => f.status === 'pass'), 'invalid_review', 'Unsupported PASS with failed/unknown findings');
  // Observations: things the reviewer noticed that no requirement covers, or could not settle.
  // They never change the verdict; they flow to the evolver and to the main session's verify list.
  if (reply.observations !== undefined) {
    insist(Array.isArray(reply.observations) && reply.observations.length <= 32, 'invalid_review', 'observations must be an array of at most 32 items');
    for (const o of reply.observations) {
      keys(o, ['file', 'line', 'severity', 'note'], 'observation');
      insist(text(o.file) && text(o.note) && ['certain','likely','possible'].includes(o.severity) && (o.line === undefined || (Number.isSafeInteger(o.line) && o.line > 0)), 'invalid_review', 'observation needs file, severity certain|likely|possible and a note');
    }
  }
  return reply.verdict;
}
// Evidence reference: `relative/file` or `relative/file:LINE`.
export function parseEvidenceRef(value) {
  const m = /^(.*?)(?::(\d+))?$/.exec(value);
  const line = m[2] === undefined ? null : Number(m[2]);
  insist(line === null || (Number.isSafeInteger(line) && line > 0), 'invalid_evidence', `Invalid evidence line: ${value}`);
  return { file: m[1], line };
}
export function median(values) { const v=[...values].sort((a,b)=>a-b); const m=Math.floor(v.length/2); return v.length%2 ? v[m] : (v[m-1]+v[m])/2; }
const gain = (o,a,b) => o.direction === 'min' ? b.metrics[o.metric]-a.metrics[o.metric] : a.metrics[o.metric]-b.metrics[o.metric];
export function withinRegressions(candidate, reference, objectives) {
  return objectives.every(o => Number.isFinite(candidate.metrics[o.metric]) && Number.isFinite(reference.metrics[o.metric]) && gain(o,candidate,reference) >= -o.maxRegression);
}
export function better(candidate, reference, objectives) {
  if (candidate.verdict !== 'pass' || !withinRegressions(candidate,reference,objectives)) return false;
  if (reference.verdict === 'fail') return true;
  if (reference.verdict !== 'pass') return false;
  // Lexicographic priorities: lower-priority gains cannot buy a significant loss above them.
  for (const o of objectives) {
    const improvement=gain(o,candidate,reference);
    if (improvement >= o.minImprovement) return true;
    if (improvement <= -o.minImprovement) return false;
  }
  return false;
}
