import {AsyncLocalStorage} from 'node:async_hooks';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
const liveLedger=new URL('./reservation.py',import.meta.url).pathname;
export async function measureRoles(repo,runtime,reservation,stop){
 let cumulative=0;
 const context=new AsyncLocalStorage(), roles={};
 const get=id=>roles[id]??={wallMs:0,modelCalls:0};
 const {IndependentModelCaller}=await import(join(repo,'apps/qa/src/independent-model.ts'));
 const complete=IndependentModelCaller.prototype.complete;
 IndependentModelCaller.prototype.complete=async function(...args){
  const role=this.options.purpose??'judge'; const start=performance.now();
  const resource=get(role);resource.independentCalls=(resource.independentCalls??0)+1;
  try{return await context.run(role,()=>complete.apply(this,args));}
  finally{const duration=performance.now()-start;resource.wallMs+=duration;(resource.independentCallDurationsMs??=[]).push(duration);}
 };
 // Record model usage events as they arrive, including calls made after a typed failure.
 const pkg=await import(join(repo,'packages/qa-agents/src/index.ts'));
 const prototype=(runtime==='pi'?pkg.PiRuntime:pkg.ClaudeCodeRuntime).prototype;
 const start=prototype.start;
 prototype.start=async function(...args){
   const session=await start.apply(this,args);
   const role=context.getStore()??(args[0].system?.includes('self-heal')?'heal':'main');
   const turn=session.turn.bind(session);
   session.turn=async function*(...params){
     const stamp=performance.now();
     try{for await(const e of turn(...params)){
       if(e.kind==='usage'){
         get(role).modelCalls++;
         if(runtime==='pi'){
           cumulative+=((e.inputTokens+(e.cacheWriteTokens??0))*2+(e.cacheReadTokens??0)*.2+e.outputTokens*10)/1e6;
           const receipt=spawnSync('python3',[liveLedger,reservation,String(cumulative)],{stdio:'ignore'});
           if(receipt.status!==0)stop.abort(new Error('Shared Kimi spending threshold reached'));
         }
       }
       yield e;
     }}finally{if(['main','heal'].includes(role))get(role).wallMs+=performance.now()-stamp;}
   };
   return session;
 };
 return roles;
}
