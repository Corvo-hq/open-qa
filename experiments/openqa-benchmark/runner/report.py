"""Supplement the unchanged harness summary with execution coverage, evidence and costs."""
from pathlib import Path
import json,math,os,subprocess
from collections import defaultdict,Counter
from budget import total as budget_total
base=Path(os.environ['OQA_WORKDIR']).resolve()
root=base/'owen'
out=base/'report'
out.mkdir(exist_ok=True)
rows=[]
def load(path):return json.loads(path.read_text())
def atomic(path,value):
    tmp=path.with_suffix(path.suffix+'.new');tmp.write_text(value);tmp.replace(path)
for p in sorted((root/'results/runs').glob('*/*/*/*/*/meta.json')):
    m=load(p)
    if m['tool'] not in ('open-qa','open-qa-replay','playwright'):continue
    u=m.get('usage') or {}
    cause=load(p.parent/'cause.json') if (p.parent/'cause.json').exists() else None
    rows.append(dict(tool=m['tool'],scenario=m['scenario'],version=m['variant'],repetition=m['rep'],
        observed=m['observed'],failed_step=m.get('failedStep'),bug_step=m['bugStep'],wall_s=m['wallMs']/1000,
        model=m.get('model'),roles=u.get('roles'),model_calls=u.get('modelCalls'),input_tokens=u.get('input'),
        cached_input=u.get('cache_read'),output_tokens=u.get('output'),cost_usd=u.get('costUsd'),
        classifier=m.get('classifier'),adjudication=cause,heal=m.get('heals',[]),lane=m['lane'],
        run_sha=m.get('sha'),flow_sha=m.get('flowSha'),started_at=m.get('startedAt'),finished_at=m.get('finishedAt')))
tables={}
if rows:
    subprocess.run(['node','analysis/summarize.mjs'],cwd=root,check=True,stdout=subprocess.DEVNULL)
    tables=load(root/'results/summary.json')
for tool,stats in tables.items():
    samples=[r for r in rows if r['tool']==tool]
    times=sorted(r['wall_s'] for r in samples)
    orig=Counter(r['scenario'] for r in samples if r['version']=='original' and r['observed']=='pass')
    def detected(r):
        return r['version']=='mutant' and r['observed']=='fail' and not (r['failed_step'] and r['failed_step']<r['bug_step'])
    correct=defaultdict(Counter)
    for r in samples:
        if detected(r) or r['version']!='mutant' and r['observed']=='pass':correct[r['scenario']][r['version']]+=1
    effective=sum(detected(r) and orig[r['scenario']]>=2 for r in samples)
    spend=[r['cost_usd'] for r in samples]
    spent=sum(spend) if all(isinstance(x,(float,int)) for x in spend) else None
    cross=defaultdict(Counter)
    for r in samples:
        if r['observed'] in ('fail','error'):
            cross[(r['adjudication'] or {}).get('truth','pending')][r['classifier'] or 'unclassified']+=1
    stats.update(p90WallS=times[math.ceil(len(times)*.90)-1],maxWallS=times[-1],effectiveDetections=effective,
        totalUsd=spent,costPerEffectiveDetection=spent/effective if spent is not None and effective else None,
        perScenario={s:{k:correct[s][k] for k in ('original','mutant','benign')} for s in sorted(set(x['scenario'] for x in samples))},
        unknownMutantFailureSteps=sum(detected(r) and not r['failed_step'] for r in samples),
        reviewedCauseByClassification=dict(cross),healOutcomes=dict(Counter(h['outcome']+'/'+h['cache'] for r in samples for h in r['heal'])))
meta = {
    'openqa_sha': '115c428bf499bdac5fc87ded1df6ba4266b48d33',
    'benchmark': 'b3055bf',
    'owen_harness': 'd2513219126d04a7ded37258d19bed3a9de37636',
    'openqa_retries': 0,
    'tier': 'T1',
    'judge': False,
    'viewport': [1280, 720],
    'per_mode_planned': 108,
    'tools': tables,
    'runs': rows,
    'known_spend_usd': budget_total(),
}
atomic(out/'openqa.json',json.dumps(meta,indent=2,ensure_ascii=False)+'\n')
