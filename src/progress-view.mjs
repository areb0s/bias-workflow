// Read-only view of a running workflow for the extension's widget: the journal (events.jsonl) gives
// the run id, the current round and which jobs are still open; each open job's progress.json (written
// by the Pi adapter) gives what the job is doing. Every file may be missing or half-written.
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const MAX_JOB_LINES = 8;

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

export function readRunProgress(output) {
  let runId = null, round = null;
  const open = new Map();
  let text = '';
  try { text = readFileSync(path.join(output, 'events.jsonl'), 'utf8'); } catch { /* not created yet */ }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; } // a line still being written
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'run_started' && typeof e.runId === 'string') runId = e.runId;
    else if (e.type === 'round_started' && Number.isInteger(e.number)) round = e.number;
    else if (e.type === 'job_started' && typeof e.job === 'string') open.set(e.job, { key: e.job, role: typeof e.role === 'string' ? e.role : null, candidate: typeof e.candidate === 'string' ? e.candidate : null, at: typeof e.at === 'string' ? e.at : null });
    else if (e.type === 'job_finished' && typeof e.job === 'string') open.delete(e.job);
  }
  if (!runId) { const run = readJson(path.join(output, 'run.json')); if (run && typeof run.runId === 'string') runId = run.runId; }
  const jobs = [...open.values()].sort((a, b) => a.key.localeCompare(b.key)).map((job) => {
    const p = readJson(path.join(output, 'jobs', job.key, 'progress.json'));
    return { ...job, progress: p && typeof p === 'object' && !Array.isArray(p) ? p : null };
  });
  return { runId, round, jobs };
}

const pad = (n) => String(n).padStart(2, '0');
export function formatDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)}h${pad(Math.floor((s % 3600) / 60))}m`;
  return `${Math.floor(s / 60)}m${pad(s % 60)}s`;
}
export function formatIdle(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

const squash = (text, max) => { const t = String(text).replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
// toolArgs is the leading 200 characters of the JSON arguments, so it may not parse.
export function summarizeToolArgs(toolArgs) {
  if (typeof toolArgs !== 'string' || !toolArgs) return '';
  try {
    const args = JSON.parse(toolArgs);
    if (args && typeof args === 'object') {
      for (const k of ['command', 'path', 'file_path', 'pattern', 'query', 'url']) if (typeof args[k] === 'string') return squash(args[k], 60);
      const first = Object.values(args).find((v) => typeof v === 'string');
      if (first !== undefined) return squash(first, 60);
    }
  } catch { /* truncated */ }
  return squash(toolArgs, 60);
}

const time = (iso) => { const t = typeof iso === 'string' ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : null; };
export function jobLine(job, now = Date.now()) {
  const p = job.progress ?? {};
  const role = typeof p.role === 'string' ? p.role : job.role ?? '?';
  const candidate = typeof p.candidate === 'string' ? p.candidate : job.candidate;
  const started = time(p.startedAt) ?? time(job.at);
  const parts = [[job.key, role, candidate, started === null ? null : formatDuration(now - started)].filter(Boolean).join(' ')];
  if (typeof p.tool === 'string' && p.tool) { const args = summarizeToolArgs(p.toolArgs); parts.push(args ? `${p.tool}: ${args}` : p.tool); }
  const last = time(p.lastEventAt);
  if (last !== null) parts.push(`idle ${formatIdle(now - last)}`);
  return parts.join(' · ');
}

// runs: [{ id, view: readRunProgress(...) }]. Returns the widget lines and the open job count.
export function progressLines(runs, now = Date.now()) {
  const lines = [];
  let running = 0, budget = MAX_JOB_LINES;
  for (const { id, view } of runs) {
    running += view.jobs.length;
    const shown = view.jobs.slice(0, budget);
    budget -= shown.length;
    const more = view.jobs.length - shown.length;
    lines.push(`bias-workflow ${String(view.runId ?? id).slice(0, 8)} · round ${view.round ?? '-'} · ${view.jobs.length} running${more ? ` (+${more} not shown)` : ''}`);
    for (const job of shown) lines.push(jobLine(job, now));
  }
  return { lines, running };
}
