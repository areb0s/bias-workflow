// Permission asks relayed by the Pi driver (src/pi-driver.mjs): <output>/jobs/<job>/asks/<key>.ask.json
// waits for <key>.answer.json, which the main session writes from the user's own UI. Plain fs, no Pi.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ASK='.ask.json', ANSWER='.answer.json';

// Open asks of a run, oldest job and key first. An ask is open while it has no answer file and its
// job has not finished (terminal.json); unreadable ask files are skipped until they are complete.
export function pendingAsks(output) {
  const found=[];
  let jobs;
  try { jobs=readdirSync(path.join(output,'jobs')).sort(); } catch { return found; }
  for(const job of jobs) {
    const jobDir=path.join(output,'jobs',job);
    if(existsSync(path.join(jobDir,'terminal.json'))) continue;
    const asksDir=path.join(jobDir,'asks');
    let names;
    try { names=new Set(readdirSync(asksDir)); } catch { continue; }
    for(const name of [...names].sort()) {
      if(!name.endsWith(ASK)) continue;
      const key=name.slice(0,-ASK.length);
      if(names.has(key+ANSWER)) continue;
      let ask;
      try { ask=JSON.parse(readFileSync(path.join(asksDir,name),'utf8')); } catch { continue; }
      if(!ask || typeof ask!=='object') continue;
      found.push({askFile:path.join(asksDir,name),answerFile:path.join(asksDir,key+ANSWER),jobDir,key,ask});
    }
  }
  return found;
}

// True when the ask no longer needs an answer: answered (by the user or the driver) or its job ended.
export function askClosed(entry) {
  return existsSync(entry.answerFile) || existsSync(path.join(entry.jobDir,'terminal.json'));
}

// Whole-file write through a temp file, so the driver never reads a partial answer.
export function writeAnswer(answerFile,value) {
  const temp=`${answerFile}.${process.pid}.tmp`;
  writeFileSync(temp,JSON.stringify(value)+'\n');
  renameSync(temp,answerFile);
}

// The answer file body for a dialog result: select/input/editor -> {value}, confirm -> {confirmed};
// a dismissed dialog (undefined) -> {cancelled:true}.
export function answerFor(method,result) {
  if(result===undefined || result===null) return {cancelled:true};
  if(method==='confirm') return typeof result==='boolean' ? {confirmed:result} : {cancelled:true};
  return typeof result==='string' ? {value:result} : {cancelled:true};
}
