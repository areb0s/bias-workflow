import { lstat, readdir, readFile, writeFile, mkdir, realpath, copyFile, chmod, open } from 'node:fs/promises';
import path from 'node:path';
import { bytesDigest, digest, insist } from './contracts.mjs';

const forbidden = part => ['.git','.pi','.agents','.claude','.ssh','.npmrc','.netrc','auth.json','node_modules','agents.md','agents.override.md','claude.md'].includes(part.toLowerCase()) || part.toLowerCase().startsWith('.env');
export function relativeFile(value) {
  insist(typeof value === 'string' && value.length > 0 && !value.includes('\\') && !value.includes(':') && !value.includes('\0') && !path.posix.isAbsolute(value), 'unsafe_path', 'Expected a portable relative path');
  const parts=value.split('/');
  insist(parts.every(x => x && x !== '.' && x !== '..' && !forbidden(x)), 'unsafe_path', `Unsafe or excluded path: ${value}`);
  return value;
}
export function isInside(parent, child) {
  const rel=path.relative(parent,child);
  return rel === '' || (!rel.startsWith('..'+path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
export async function noLinks(absolute) {
  const full=path.resolve(absolute), parsed=path.parse(full);
  let cursor=parsed.root;
  for (const part of full.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    cursor=path.join(cursor,part);
    const stat=await lstat(cursor);
    insist(!stat.isSymbolicLink(), 'symlink', `Links/junctions are not allowed: ${cursor}`);
  }
  return full;
}
export async function ensureNewDirectory(directory) {
  await noLinks(path.dirname(path.resolve(directory)));
  await mkdir(directory); // Never reuse, overwrite, resume or delete an unknown directory.
}
export async function writeJson(file,value) {
  await writeFile(file, JSON.stringify(value,null,2)+'\n', {flag:'wx'});
}
export async function readJson(file) { return JSON.parse(await readFile(file,'utf8')); }
export async function tree(root, selected, maxBytes=64*1024*1024) {
  await noLinks(root);
  const files=new Map(); let total=0;
  async function visit(rel) {
    relativeFile(rel);
    const full=path.join(root,...rel.split('/'));
    await noLinks(full);
    const stat=await lstat(full);
    if (stat.isDirectory()) {
      for (const child of (await readdir(full)).sort()) await visit(rel+'/'+child);
    } else {
      insist(stat.isFile(), 'unsafe_path', `Not a regular file: ${rel}`);
      if (files.has(rel)) return;
      total += stat.size;
      insist(total <= maxBytes, 'snapshot_limit', 'Snapshot byte limit exceeded');
      const body=await readFile(full);
      insist(body.length === stat.size, 'source_changed', `File changed during snapshot: ${rel}`);
      files.set(rel, {path:rel, hash:bytesDigest(body), size:body.length, executable:Boolean(stat.mode & 0o111)});
    }
  }
  for (const rel of selected ?? (await readdir(root)).sort()) await visit(rel);
  const entries=[...files.values()].sort((a,b)=>a.path.localeCompare(b.path,'en'));
  insist(entries.length > 0, 'empty_snapshot', 'No source files');
  return {digest:digest(entries), files:entries, bytes:total};
}
export async function snapshot(source,destination,selected,maxBytes) {
  const before=await tree(source,selected,maxBytes);
  await ensureNewDirectory(destination);
  for (const f of before.files) {
    const target=path.join(destination,...f.path.split('/'));
    await mkdir(path.dirname(target),{recursive:true});
    await copyFile(path.join(source,...f.path.split('/')),target);
    if (process.platform !== 'win32') await chmod(target,f.executable ? 0o755 : 0o644);
  }
  const copied=await tree(destination,undefined,maxBytes);
  insist(copied.digest === before.digest && (await tree(source,selected,maxBytes)).digest === before.digest, 'source_changed', 'Snapshot changed during copy');
  return copied;
}
export async function assertTree(root,expected,maxBytes) {
  insist((await tree(root,undefined,maxBytes)).digest === expected, 'artifact_changed', `Artifact changed after binding: ${root}`);
}
export async function pinFiles(files,base) {
  const result=[];
  for (const entry of files) {
    const full=path.resolve(base,entry); await noLinks(full);
    const stat=await lstat(full);
    insist(stat.isFile(), 'invalid_verifier', 'Verifier pins must be regular files');
    result.push({path:await realpath(full),hash:bytesDigest(await readFile(full))});
  }
  return result;
}
export async function assertPins(pins) {
  for (const f of pins) {
    await noLinks(f.path);
    insist(bytesDigest(await readFile(f.path)) === f.hash, 'verifier_changed', `Trusted input changed: ${f.path}`);
  }
}
export async function createJournal(root) {
  const handle=await open(path.join(root,'events.jsonl'),'wx');
  let sequence=0, chain=Promise.resolve();
  return {
    record(type,data={}) {
      const entry={sequence:++sequence,at:new Date().toISOString(),type,...data};
      chain=chain.then(()=>handle.write(JSON.stringify(entry)+'\n')).then(()=>handle.sync());
      return chain;
    },
    async close() { await chain; await handle.close(); }
  };
}
