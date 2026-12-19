// Stand-in for the Pi CLI in --mode rpc: the scenario is chosen by the --model value.
// The driver sends {id:'p1',type:'prompt'} on stdin; the fake answers it and emits agent events.
//   fake/ok               events, settle, exit when the driver closes stdin
//   fake/hang             agent_start, then no further event and no exit
//   fake/tool-then-hang   agent_start and one tool call, then no further event and no exit
//   fake/settle-then-hang a complete settled run, then the process lingers without exiting
//   fake/ask              a tool call that opens a permission select; the reply summary is the answer
import readline from 'node:readline';

const args=process.argv.slice(2);
const model=args[args.indexOf('--model')+1];
const emit=event=>process.stdout.write(JSON.stringify(event)+'\n');
const hang=()=>setInterval(()=>{},1e6);
const reply=summary=>({type:'message_end',message:{role:'assistant',content:[{type:'text',text:JSON.stringify({status:'completed',summary})}],stopReason:'stop',usage:{input:1,output:1,cacheRead:0,cacheWrite:0}}});
const tool={type:'tool_execution_start',toolCallId:'c1',toolName:'bash',args:{command:'npm test '+'x'.repeat(400)}};
const toolEnd={type:'tool_execution_end',toolCallId:'c1',toolName:'bash',result:{content:[{type:'text',text:'ok'}]},isError:false};
const ASK={type:'extension_ui_request',id:'u1',method:'select',title:'Allow?',options:['Allow once','Allow for session (MXC off)','Deny']};

let started=false, waitingFor=null;
const lines=readline.createInterface({input:process.stdin});
lines.on('line',line=>{
  let message; try { message=JSON.parse(line); } catch { return; }
  if(!started && message.type==='prompt') {
    started=true;
    emit({type:'response',id:message.id,command:'prompt',success:true,data:{disposition:'started'}});
    run();
    return;
  }
  if(waitingFor && message.type==='extension_ui_response' && message.id===waitingFor) {
    waitingFor=null;
    emit(toolEnd);
    emit(reply(message.cancelled ? 'cancelled' : message.value ?? String(message.confirmed)));
    emit({type:'agent_settled'});
  }
});
// Closing stdin ends an RPC Pi (exit 0), unless the scenario keeps it alive with hang().
lines.on('close',()=>{});

function run() {
  emit({type:'agent_start'});
  if(model==='fake/hang') return hang();
  emit(tool);
  if(model==='fake/tool-then-hang') return hang();
  if(model==='fake/ask') { waitingFor=ASK.id; emit(ASK); return; }
  emit(toolEnd);
  emit(reply('x'));
  emit({type:'agent_settled'});
  if(model==='fake/settle-then-hang') hang();
}
