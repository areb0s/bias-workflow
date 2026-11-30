#!/usr/bin/env node
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadConfig, runWorkflow } from './workflow.mjs';
import { digest, insist } from './contracts.mjs';

const help=`Bias workflow v2 (Node >=22.19)
  node src/cli.mjs validate --config /path/workflow.json
  node src/cli.mjs run --config /path/workflow.json --output /new/run/directory
  node src/cli.mjs demo [--output /new/run/directory]

run launches exactly the configured commands. Review them before running.
Output parent must exist; output must not exist and must be outside source.
No commit, push, source application, package install, automatic retry or auto-approval.
Demo uses deterministic drivers, not model API calls.
`;
const [action,...argv]=process.argv.slice(2);
async function main() {
  if(!action || ['--help','-h','help'].includes(action)) { process.stdout.write(help); return; }
  insist(['validate','run','demo'].includes(action),'usage','Unknown action');
  const options={};
  for(let i=0;i<argv.length;i+=2) {
    insist(['--config','--output'].includes(argv[i]) && argv[i+1] && !options[argv[i]],'usage','Expected unique --config / --output options');
    options[argv[i]]=argv[i+1];
  }
  if(action==='demo') insist(!options['--config'],'usage','Demo has a fixed local config');
  const configFile=action==='demo' ? fileURLToPath(new URL('../examples/local-demo/workflow.json',import.meta.url)) : options['--config'];
  insist(configFile,'usage','--config required');
  if(action==='validate') {
    const {config}=await loadConfig(configFile);
    console.log(JSON.stringify({valid:true,configDigest:digest(config),specDigest:digest(config.spec),candidates:config.candidates.length,note:'Schema validation only; no commands executed.'},null,2)); return;
  }
  let scratch=process.env.TMPDIR || os.tmpdir();
  if(process.platform==='win32') scratch=scratch.replace(/^\/([a-z])\//i,'$1:/');
  const output=options['--output'] ?? (action==='demo' ? path.join(scratch,'bias-workflow-v2-'+randomUUID()) : null);
  insist(output,'usage','--output required');
  const controller=new AbortController();
  const abort=()=>controller.abort(); process.once('SIGINT',abort); process.once('SIGTERM',abort);
  try {
    const result=await runWorkflow({configFile,output,signal:controller.signal});
    console.log(JSON.stringify({status:result.status,failure:result.failure,artifactVerdict:result.artifactVerdict,accepted:result.accepted,summary:path.join(path.resolve(output),'summary.json'),evidence:path.join(path.resolve(output),'result.json'),note:action==='demo'?'Deterministic process demo; not evidence of LLM quality or production speedup.':undefined},null,2));
    if(result.status!=='completed' || result.artifactVerdict!=='pass') process.exitCode=2;
  } finally { process.removeListener('SIGINT',abort); process.removeListener('SIGTERM',abort); }
}
main().catch(error=>{console.error(JSON.stringify({status:'blocked',code:error.code ?? 'error',reason:error.message})); process.exitCode=2;});
