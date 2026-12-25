import os
import json,datetime
from pathlib import Path
base=Path(os.environ['OQA_WORKDIR']).resolve()
def enrich(path):
    d=path.parent
    receipt=d/'run/run.json'
    event_file=d/'run/events.ndjson'
    if not receipt.is_file() or not event_file.is_file():return
    m=json.loads(path.read_text())
    run=json.loads(receipt.read_text())
    es=[json.loads(s) for s in event_file.read_text().splitlines()]
    failed={e['step'] for e in es if e['kind']=='step_finished' and e['status']=='failed'}
    first=next((e for e in es if e['kind']=='expect_result' and e.get('step') in failed and e.get('result',{}).get('passed') is False),None)
    start=datetime.datetime.fromisoformat(m['startedAt']).timestamp()*1000
    at=round(run['run']['startedAt']+first['t']-start) if first and m['observed']!='pass' else None
    reviews=[e for e in es if e['kind']=='reviewer_result']
    interruption=[r for r in reviews if r['result']['status']=='incomplete' and 'timed out' in r['result'].get('reason','').lower()]
    missing=[e for e in es if e['kind']=='usage' and e.get('costUnknown') and not any(e.get(k) for k in ('inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens'))]
    observed=m.get('usage') or {}
    m.update(toFailedTypedCheckMs=at,fullRunMs=m['wallMs'],reviewerInterruptedOrTimedOut=len(interruption),
             reviewerIncompleteMs=None if not interruption else (observed.get('roles',{}).get('reviewer') or {}).get('wallMs'),
             missingUsageEvents=len(missing),timeAfterFailedCheckMs=m['wallMs']-at if at is not None else None,
             reviewVerdicts=[dict(original=r.get('originalVerdict'),final=r.get('verdict'),status=r['result']['status']) for r in reviews])
    roles=observed.get('roles') or {}
    had_reviewer=any(r['result']['status']!='skipped' for r in reviews)
    if not had_reviewer and 'reviewer' in roles and 'wallMs' not in roles['reviewer']:
        del roles['reviewer']
        observed['modelCalls']=sum(r.get('modelCalls',0) for r in roles.values())
        u=d/'usage.json'
        if u.is_file():
            tmpu=u.with_suffix('.new');tmpu.write_text(json.dumps(observed,indent=2));tmpu.replace(u)
    if had_reviewer:
        reviewer=roles.setdefault('reviewer',{})
        measured=reviewer.get('independentCallDurationsMs',[])
        if len(measured)==len(reviews):
            m['reviewerIncompleteMs']=sum(measured[i] for i,r in enumerate(reviews) if r in interruption)
        elif len(interruption)!=len(reviews):
            m['reviewerIncompleteMs']=None
        reviewer['runtimeUsageEventCount']=reviewer.get('runtimeUsageEventCount',reviewer.get('modelCalls'))
        reviewer['modelCalls']=max(reviewer.get('modelCalls',0),reviewer.get('independentCalls',0),sum(r['result']['status']!='skipped' for r in reviews))
        observed['modelCalls']=sum(r.get('modelCalls',0) for r in roles.values())
        m['usage']=observed
        u=d/'usage.json'
        if u.is_file():
            tmpu=u.with_suffix('.new');tmpu.write_text(json.dumps(observed,indent=2));tmpu.replace(u)
    diagnostics=[e.get('reason','') for e in es if e['kind']=='step_finished' and e.get('status')=='failed']
    m['observedModel429']=any('429' in s and ('rate' in s.lower() or 'too many' in s.lower()) for s in diagnostics)
    m['observedTimeout']=any('timeout' in s.lower() or 'timed out' in s.lower() for s in diagnostics) or bool(interruption)
    tmp=path.with_suffix('.new');tmp.write_text(json.dumps(m,indent=2));tmp.replace(path)
if __name__=='__main__':
    for p in (base/'owen/results/runs').glob('open-qa*/*/*/*/*/meta.json'):enrich(p)

def enrich_concurrency():
    files=list((base/'owen/results/runs').glob('*/*/*/*/*/meta.json'))
    intervals=[]
    for path in files:
        data=json.loads(path.read_text())
        if data.get('startedAt') and data.get('finishedAt'):
            intervals.append((path,data,datetime.datetime.fromisoformat(data['startedAt']),datetime.datetime.fromisoformat(data['finishedAt'])))
    for path,data,start,end in intervals:
        overlap=[(a,b) for _,_,a,b in intervals if a<end and b>start]
        data['concurrentAtStart']=sum(a<=start<b for a,b in overlap)
        data['concurrentPeak']=max((sum(a<=t<b for a,b in overlap) for t in [start]+[a for a,b in overlap if a>start]),default=1)
        tmp=path.with_suffix('.next');tmp.write_text(json.dumps(data,indent=2));tmp.replace(path)
if __name__=='__main__':enrich_concurrency()
