import {realpathSync,readFileSync,existsSync,writeFileSync,readdirSync,cpSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {ROOT} from './lib.mjs';
async function snapshotDigest(root){
 const {createHash}=await import('node:crypto');
 const {relative}=await import('node:path');
 const h=createHash('sha256');
 function update(path){
   for(const f of readdirSync(path,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
     const item=join(path,f.name);
     if(f.isDirectory())update(item);
     else if(f.isFile())h.update(relative(root,item)).update('\0').update(createHash('sha256').update(readFileSync(item)).digest());
     else throw Error('Unexpected cache snapshot entry');
   }
 }
 if(existsSync(root))update(root);
 return h.digest('hex');
}
export async function openQa(tool,s,l,out,runtime,exec,timeout){
 const plan=JSON.parse(readFileSync(process.env.OPEN_QA_PLAN,'utf8'));
 const suite=plan.lanes[l.app+'-'+l.n];
 const mode=tool==='open-qa-replay'?'replay':'agent';
 const entry=suite.flows[s.id];
 if(!entry)throw Error('Flow missing from frozen input');
 const {createHash}=await import('node:crypto');
 const flow=realpathSync(join(suite.root,entry.path));
 if(createHash('sha256').update(readFileSync(flow)).digest('hex')!==entry.sha256)throw Error('Frozen flow SHA-256 mismatch');
 if(!existsSync(join(ROOT,'../proof',s.app,s.name,'mutant','effect.png'))||!existsSync(join(ROOT,'../proof',s.app,s.name,'benign','effect.png')))throw Error('Verify both variants independently and save the local proof before scoring');
 const snapshot=join(ROOT,'../recordings/cache',s.app,s.name);
 const cache=join(suite.root,'cache');
 if(tool==='open-qa-replay'||tool==='open-qa-recording'){
   if(!realpathSync(suite.root).startsWith(realpathSync(join(ROOT,'../frozen'))+'/')) throw Error('Cache outside execution workspace');
   if(tool==='open-qa-replay'&&!existsSync(join(snapshot,'capture.json')))throw Error('Missing recording receipt');
   rmSync(cache,{recursive:true,force:true});
   if(tool==='open-qa-replay'){
     const capture=JSON.parse(readFileSync(join(snapshot,'capture.json')));
     if(capture.flowSha!==plan.flowSha||capture.lane!==l.n)throw Error('Recording belongs to another flow revision or lane');
     if(existsSync(join(snapshot,'cache')))cpSync(join(snapshot,'cache'),cache,{recursive:true});
     if(await snapshotDigest(cache)!==capture.cacheSha256)throw Error('Restored replay cache differs from the recording');
   }
 }
 const code=await exec('python3',[join(process.env.OQA_RUNNER,'launch.py'),suite.root,flow,l.auth,runtime,mode,out],{},join(out,'tool.log'),timeout);
 const timing=join(out,'timing.json');
 if(existsSync(timing)){
  const data=JSON.parse(readFileSync(timing));
  data.flowSha=plan.flowSha;data.flowFileSha256=entry.sha256;
  data.harnessSha='d2513219126d04a7ded37258d19bed3a9de37636';
  writeFileSync(timing,JSON.stringify(data,null,2));
 }
 if(tool==='open-qa-recording'){
    mkdirSync(snapshot,{recursive:true});
    if(existsSync(cache))cpSync(cache,join(snapshot,'cache'),{recursive:true});
    const verdict=existsSync(timing)?JSON.parse(readFileSync(timing)).verdict:'error';
    writeFileSync(join(snapshot,'capture.json'),JSON.stringify({flowSha:plan.flowSha,lane:l.n,cacheSha256:await snapshotDigest(cache),verdict,source:out}));
 }
 return code;
}
