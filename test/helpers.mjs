import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';

export const fixture=fileURLToPath(new URL('./fixtures/driver.mjs',import.meta.url));
export async function setup(options={}) {
  let scratch=process.env.TMPDIR || os.tmpdir();
  if(process.platform==='win32') scratch=scratch.replace(/^\/([a-z])\//i,'$1:/');
  const root=await mkdtemp(path.join(scratch,'bias-v2-test-'));
  const source=path.join(root,'source'); await mkdir(source);
  await writeFile(path.join(source,'unique.mjs'),await readFile(new URL('../examples/local-demo/source/unique.mjs',import.meta.url)));
  const verifier=path.join(root,'verify.mjs'); await writeFile(verifier,await readFile(new URL('../examples/local-demo/verify.mjs',import.meta.url)));
  const config=JSON.parse(await readFile(new URL('../examples/local-demo/workflow.json',import.meta.url),'utf8'));
  const driver=mode=>({command:[process.execPath,fixture,mode]});
  config.checks[0].command=[process.execPath,verifier];
  config.candidates=[{id:'alpha',driver:driver(options.alpha ?? 'set')},{id:'beta',driver:driver(options.beta ?? 'map')}];
  config.evaluator=driver(options.evaluator ?? 'set');
  if(options.integrator) config.integrator=driver(options.integrator); else delete config.integrator;
  if(options.evolver) {config.evolver=driver(options.evolver);config.specReviewer=driver(options.specReviewer ?? 'approve-spec');}
  if(options.verification) config.verification=options.verification;
  config.budget.rounds=options.rounds ?? 1;
  config.budget.measurementRepeats=1;
  const configFile=path.join(root,'workflow.json');
  await writeFile(configFile,JSON.stringify(config,null,2));
  return {root,source,verifier,config,configFile,output:path.join(root,'run'),driver,async save(){await writeFile(configFile,JSON.stringify(config,null,2));}};
}
