import {readFileSync,readdirSync,writeFileSync,cpSync,existsSync,rmSync} from 'node:fs';
import {join,resolve,basename} from 'node:path';
import {execFileSync} from 'node:child_process';
const [repo,root,flow,state,runtime,mode,out]=process.argv.slice(2);
const {runCommand}=await import(join(repo,'apps/qa/src/run-command.ts'));
const {HttpStageClient}=await import(join(repo,'apps/qa/src/http-stage-client.ts'));
const {exportCommand}=await import(join(repo,'apps/qa/src/export-command.ts'));
const {parse}=await import(join(process.env.OQA_WORKDIR,'owen/node_modules/yaml/dist/index.js'));
const storageState=JSON.parse(readFileSync(state));
const opts={root,runtime:runtime==='claude'?'claude-code':'pi',retries:0,acceptEstimate:true};
const programFlow=flow.endsWith('.flow.ts');
const target=basename(resolve(flow,'..'));
const config=parse(readFileSync(join(root,'config.yaml'),'utf8'));
if(config.targets?.[target])opts.target=target;
const requirementStepById=new Map();
if(programFlow){
 const {ModelReviewer}=await import(join(repo,'packages/qa-engine/src/reviewer.ts'));
 const evaluate=ModelReviewer.prototype.evaluate;
 let latest=null;
 ModelReviewer.prototype.evaluate=function(review,...rest){
  for(const {instruction,evidence} of review.steps){
    const definition=JSON.parse(instruction);
    const label=definition.do?.match(/^\[s(\d+)\]/i);
    if(label)latest=Number(label[1]);
    if(latest)requirementStepById.set(evidence.step,latest);
  }
  return evaluate.call(this,review,...rest);
 };
}
if(runtime==='pi'){opts.model='Kimi-K3.1-Pro';opts.modelAccess='env';}
if(mode==='agent')opts.replay='off';
const {measureRoles}=await import('./instrument.mjs');
const reservation=String(process.pid);
const spendingStop=new AbortController();
const roles=await measureRoles(repo,runtime,reservation,spendingStop);
const before=new Set(existsSync(join(root,'runs'))?readdirSync(join(root,'runs')):[]);
const output=[];
const started=Date.now();
const code=await runCommand(flow,opts,{signal:spendingStop.signal,output:(line)=>output.push(line),connectStage(handle){
 const stage=new HttpStageClient(handle);
 const openView=stage.openView;
 stage.openView=(request,signal)=>openView({...request,...(request.type==='page'?{storageState,viewport:{width:1280,height:720}}:{})},signal);
 return stage;
}});
const finished=Date.now();
const ids=readdirSync(join(root,'runs')).filter(id=>!before.has(id)&&existsSync(join(root,'runs',id,'run.json')));
if(ids.length!==1)throw Error('Expected one open-qa run, found '+ids.length);
const id=ids[0],dir=join(root,'runs',id);
cpSync(dir,join(out,'run'),{recursive:true});
let raw;
const orig=console.log;
try{console.log=value=>raw=value;await exportCommand(id,{root});}finally{console.log=orig;}
const ctrf=JSON.parse(raw);
const readJson=file=>JSON.parse(readFileSync(file,'utf8'));
const run=readJson(join(dir,'run.json'));
const events=readFileSync(join(dir,'events.ndjson'),'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
const steps=programFlow?[]:parse(readFileSync(flow,'utf8')).steps;
const failed=events.find(e=>e.kind==='step_finished'&&e.status==='failed');
const failureAssertion=failed&&events.find(e=>e.kind==='expect_result' && e.step===failed.step && e.result?.passed===false);
const tag=failureAssertion?.condition?.matches?.match(/^s(\d+):/i);
const ordinal=!failed?null:programFlow?(tag?Number(tag[1]):requirementStepById.get(failed.step)??null):steps.findIndex((step,i)=>step.id===failed.step||(!step.id&&failed.step==='step-'+(i+1)))+1 || null;
if(ordinal)ctrf.results.tests[0].steps=[{name:ordinal+'. Requirement step',status:'failed'}];
const verdict=run.result?.verdict??run.run?.verdict;
if(verdict&& !['passed','failed'].includes(verdict))ctrf.results.tests[0].status='other';
writeFileSync(join(out,'ctrf.json'),JSON.stringify(ctrf,null,2));
const usage=run.result?.usage;
const samples=events.filter(e=>e.kind==='usage');
const u=usage??Object.fromEntries(['inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens'].map(key=>[key,samples.reduce((a,v)=>a+(v[key]??0),0)]));
const stats={input:u.inputTokens+(u.cacheReadTokens??0)+(u.cacheWriteTokens??0),cache_read:u.cacheReadTokens??0,output:u.outputTokens,modelCalls:samples.length};
const audit=run.run.metadata.attemptAudit;
const agentSteps=new Set(events.filter(e=>e.step && (e.kind==='usage' && ['main','heal'].includes(e.source) || e.kind==='action' && e.by==='agent')).map(e=>e.step));
const replayAttempted=new Set(events.filter(e=>e.step&&(e.by==='replay'||e.phase==='replaying')).map(e=>e.step));
const replayed=[...replayAttempted].filter(step=>!agentSteps.has(step));
const fallbackAfterAttempt=[...replayAttempted].filter(step=>agentSteps.has(step));
const warnings=events.filter(e=>e.kind==='cache_warning').map(e=>({step:e.step,reason:e.message}));
const unavailable=new Set(warnings.filter(w=>!replayAttempted.has(w.step)&&agentSteps.has(w.step)).map(w=>w.step));
const replayCounts={replayAttempted:[...replayAttempted],replayed,agentExecuted:[...agentSteps],fallbackAfterAttempt,validationOrLookupFallback:[...unavailable],warnings};
if(mode==='replay')replayCounts.coverage=agentSteps.size?'partial':replayed.length?'full':'no-step';

for(const row of audit?.usage??[]){
 const role=roles[row.role]??={wallMs:0,modelCalls:0};
 role.uncachedInput=(role.uncachedInput??0)+(row.inputTokens??0)+(row.cacheWriteTokens??0);
 role.cachedInput=(role.cachedInput??0)+(row.cacheReadTokens??0);
 role.output=(role.output??0)+(row.outputTokens??0);
}
stats.modelCalls=Object.values(roles).reduce((a,x)=>a+x.modelCalls,0);
stats.roles=roles;
stats.costUsd=runtime==='pi'?((stats.input-stats.cache_read)*2+stats.cache_read*.2+stats.output*10)/1e6:null;
writeFileSync(join(out,'usage.json'),JSON.stringify(stats,null,2));
writeFileSync(join(out,'timing.json'),JSON.stringify({startedAt:new Date(started).toISOString(),finishedAt:new Date(finished).toISOString(),wallMs:finished-started,runId:id,failedStep:ordinal,sha:execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),runtime,retries:0,tier:"T1",judge:false,viewport:[1280,720],flow:basename(flow),verdict,replayCounts,classifier:run.classification?.category??null,classifierSource:run.classification?.source??null,reviewer:audit?.reviewer?.map(({status,reason})=>({status,reason})),heals:events.filter(e=>e.kind==="heal_result").map(({step,outcome,cache,mode})=>({step,outcome,cache,mode}))},null,2));
rmSync(join(process.env.OQA_WORKDIR,'reservations',reservation+'.json'),{force:true});
process.exitCode=code;
