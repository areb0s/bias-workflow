// Mechanical non-functional checks on a delivered artifact. Ported from the gate loop
// (experiments/fd-review-lean/gate.mjs hygiene()); origin/donor integrity is already enforced by
// the engine's digests, so only the artifact-local rules remain here.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';

const NODE_BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, '')));

export function walk(dir, rel = '', out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const r = rel ? `${rel}/${name}` : name;
    if (statSync(full).isDirectory()) walk(full, r, out); else out.push(r);
  }
  return out;
}

export function importSpecifiers(source) {
  const specs = [];
  const re = /(?:^|[^\w.])import\s*(?:[\w*{}\s,$]+\s*from\s*)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(source))) specs.push(m[1] ?? m[2] ?? m[3]);
  return specs;
}

export function isExternal(spec) {
  if (spec.startsWith('node:') || spec.startsWith('.') || spec.startsWith('/') || /^[A-Za-z]:/.test(spec) || spec.startsWith('file:')) return false;
  return !NODE_BUILTINS.has(spec.split('/')[0]);
}

// Items: { class, detail }. Classes: required-path-missing, external-dependency.
export function hygiene(workspace, { requiredPaths = [], noExternalDependencies = false } = {}) {
  const items = [];
  for (const rel of requiredPaths) if (!existsSync(path.join(workspace, ...rel.split('/')))) items.push({ class: 'required-path-missing', detail: `${rel} is missing from the delivered artifact` });
  if (noExternalDependencies) {
    const external = [];
    for (const rel of walk(workspace)) {
      if (/(^|\/)node_modules\//.test(rel)) continue;
      if (/\.(mjs|cjs|js)$/.test(rel)) for (const spec of importSpecifiers(readFileSync(path.join(workspace, rel), 'utf8'))) if (isExternal(spec)) external.push(`${rel} imports "${spec}"`);
      if (/(^|\/)package\.json$/.test(rel)) {
        try { const pkg = JSON.parse(readFileSync(path.join(workspace, rel), 'utf8')); for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) if (pkg[k] && Object.keys(pkg[k]).length) external.push(`${rel} declares ${k}: ${Object.keys(pkg[k]).join(', ')}`); } catch { /* not JSON: ignore */ }
      }
    }
    if (external.length) items.push({ class: 'external-dependency', detail: `the artifact must be dependency-free (Node built-ins and relative imports only): ${[...new Set(external)].slice(0, 10).join('; ')}` });
  }
  return items;
}
