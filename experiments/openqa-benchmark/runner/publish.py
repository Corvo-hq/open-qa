"""Generate the requested report using the locked scorer, then add descriptive measurements."""
import os,runpy,statistics
from pathlib import Path
import fcntl
_report_lock=(Path(os.environ['OQA_WORKDIR'])/'publish.lock').open('a')
fcntl.flock(_report_lock,fcntl.LOCK_EX)
runpy.run_path(str(Path(__file__).with_name('adjudicate-agent.py')),run_name='__main__')
runpy.run_path(str(Path(__file__).with_name('adjudicate-replay.py')),run_name='__main__')
runpy.run_path(str(Path(__file__).with_name('enrich-timing.py')),run_name='__main__')
from report import *
from collections import Counter
data=load(out/'openqa.json')
from datetime import datetime
data['generatedAt']=datetime.now().astimezone().isoformat()
data['frozenFlowShas']={}
for tool,mode in [('open-qa','agent'),('open-qa-replay','replay')]:
    data['frozenFlowShas'][mode]={}
    for row in data['runs']:
        if row['tool']==tool and row['flow_sha']:
            data['frozenFlowShas'][mode][row['scenario'].split('/')[0]]=row['flow_sha']

records=[]
for p in sorted((base/'recordings').glob('runs/*/*/*/*/*/meta.json')):
    r=load(p)
    records.append({k:r.get(k) for k in ('scenario','observed','wallMs','startedAt','finishedAt','usage','flowSha','loadAverage')})
data['recordings']=records
data['timedHostConditions']={'replayConcurrency':2,'playwrightConcurrency':2,'maxStartOneMinuteLoad':12,'minStartAvailableMiB':4096,'source':'/proc/meminfo, /proc/vmstat pswpin and host loadavg','externalActivity':None}

totals={}
for tool,group in tables.items():
    counts=Counter()
    per_role=defaultdict(lambda:Counter())
    for p in sorted((root/'results/runs'/tool).glob('*/*/*/*/meta.json')):
        m=load(p)
        phases=m.get('replayCounts',{})
        for k in ['replayed','agentExecuted','fallbackAfterAttempt','replayAttempted']:counts[k]+=len(phases.get(k,[]))
        for role,values in (m.get('usage') or {}).get('roles',{}).items():
            per_role[role].update({k:v for k,v in values.items() if isinstance(v,(float,int))})
        for x in data['runs']:
            if (x['tool'],x['scenario'],x['version'],x['repetition'])==(tool,m['scenario'],m['variant'],m['rep']):
                x['load_average']=m.get('loadAverage')
                x['swapInPagesDuringRun']=m.get('swapInPagesDuringRun')
                for key in ['toFailedTypedCheckMs','fullRunMs','reviewerInterruptedOrTimedOut','reviewerIncompleteMs','timeAfterFailedCheckMs','reviewVerdicts','concurrentAtStart','concurrentPeak','observedModel429','observedTimeout']:x[key]=m.get(key)
                x['replay_steps']=phases
                receipt=p.parent/'run/run.json'
                if receipt.exists() and m['observed'] in ('fail','error'):
                    classification=(load(receipt).get('classification') or {})
                    x['classifierSource']=classification.get('source')
                    x['classifierCause']=classification.get('cause')
                    x['classifierNeedsReview']=classification.get('needsReview')
                    if classification.get('category') is None:
                        x['unclassifiedReason']=classification.get('reason')
                log=p.parent/'run/events.ndjson'
                if log.exists():
                    events=map(json.loads,log.read_text().splitlines())
                    unknown=Counter(e.get('source') or 'main' for e in events if e.get('kind')=='usage' and e.get('costUnknown') and not any(e.get(k) for k in ('inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens')))
                    x['missing_usage_events']=dict(unknown)
                    x['cost_is_lower_bound']=bool(unknown)
                break
    totals[tool]={'roles':dict(per_role),'stepCounts':counts}
for tool,summary in totals.items():
    for role,measurement in summary['roles'].items():
        missing=sum(r.get('missing_usage_events',{}).get(role,0) for r in data['runs'] if r['tool']==tool)
        measurement['missingUsageEvents']=missing
        known=(measurement.get('uncachedInput',0)*2+measurement.get('cachedInput',0)*.2+measurement.get('output',0)*10)/1e6
        measurement['knownCostUsd']=None if missing and not known else known
        measurement['costIncomplete']=bool(missing)
data['telemetry']=totals
coverage={}
for kind in ['full','partial','no-step']:
    rs=[r for r in data['runs'] if r['tool']=='open-qa-replay' and r.get('replay_steps',{}).get('coverage')==kind]
    if rs:
        times=[r['wall_s'] for r in rs]
        coverage[kind]={'count':len(rs),'medianWallS':statistics.median(times),'medianKnownUsd':statistics.median([r['cost_usd'] for r in rs if r['cost_usd'] is not None]) if any(r['cost_usd'] is not None for r in rs) else None,'totalWallS':sum(times),'reportedUsd':sum((r['cost_usd'] or 0) for r in rs),'cacheWarnings':dict(Counter(w['reason'] for r in rs for w in r.get('replay_steps',{}).get('warnings',[])))}
data['yaml_replay_coverage']=coverage
data['limitations']=[
    'Program and YAML flows differ in assertion coverage and execution mode.',
    'Recorded model spend is a lower bound where token usage is missing.',
]
tool_names=['open-qa','open-qa-replay','playwright']
data['rounds']={}
for tool in tool_names:
    rs=[r for r in data['runs'] if r['tool']==tool]
    grouped=defaultdict(list)
    for r in rs:grouped[(r['scenario'],r['version'])].append(r)
    triplets=[group for group in grouped.values() if {r['repetition'] for r in group}=={1,2,3}]
    stats=tables.get(tool,{})
    data['rounds'][tool]={
        'samplesPerRound':[sum(r['repetition']==n for r in rs) for n in (1,2,3)],
        'completeRounds':sum(all(sum(r['repetition']==n for r in group)==1 for group in grouped.values()) and len(grouped)==36 for n in (1,2,3)),
        'sensitivityDenominator':sum(stats.get(k,0) for k in ('tp','early','fn')),
        'specificityDenominator':sum(stats.get(k,0) for k in ('tn','fp')),
        'threeRunAgreement':sum(len({r['observed'] for r in g})==1 for g in triplets)/len(triplets) if triplets else None,
        'threeRunAgreementDenominator':len(triplets),
        'flowsWithTwoOriginalPasses':sum(sum(r['observed']=='pass' for r in g)>=2 for (scenario,variant),g in grouped.items() if variant=='original')}
data['costByVersion']={}
for tool in tool_names:
    data['costByVersion'][tool]={}
    for version in ['original','mutant','benign','all']:
        costs=[r['cost_usd'] for r in data['runs'] if r['tool']==tool and (r['version']==version or version=='all') and r['cost_usd'] is not None]
        data['costByVersion'][tool][version]={'knownCount':len(costs),'meanUsd':statistics.mean(costs) if costs else None,'medianUsd':statistics.median(costs) if costs else None}
coverage_stats=defaultdict(Counter)
for app in data['frozenFlowShas']['replay']:
    coverage_doc=load(Path(__file__).resolve().parents[1]/'yaml/coverage.json')['flows']
    for row in data['runs']:
        if row['tool']!='open-qa-replay' or row['version']!='mutant' or not row['scenario'].startswith(app+'/'):continue
        flow=coverage_doc[row['scenario'].replace('/','.')+'-yaml']
        step=next(s for s in flow if s['step']=='s'+str(row['bug_step']))
        designation=step['coverage']
        result='error' if row['observed']=='error' else 'missed' if row['observed']=='pass' else 'early' if row['failed_step'] and row['failed_step']<row['bug_step'] else 'detected'
        coverage_stats[designation][result]+=1
        row['frozenExpectCoverageAtBugStep']=designation
data['yamlDetectionByExpectationCoverage']={k:dict(v) for k,v in coverage_stats.items()}
replay_rows=[r for r in data['runs'] if r['tool']=='open-qa-replay']
data['yamlReplayHealSummary']={'runsWithHeal':sum(bool(r['heal']) for r in replay_rows),'totalHealEvents':sum(len(r['heal']) for r in replay_rows),'outcomes':dict(Counter((e.get('outcome') or 'unknown')+'/'+(e.get('cache') or 'unknown') for r in replay_rows for e in r['heal']))}
data['yamlReplayWarnings']=dict(Counter(w['reason'] for r in replay_rows for w in r.get('replay_steps',{}).get('warnings',[])))
browser_timing=[]
for phase in ['runs','retries']:
    for p in sorted((base/'browser-use-timing'/phase).glob('*/*/*/*/*/meta.json')):
        m=load(p);u=m.get('usage') or {}
        cost=((u['input']-u.get('cache_read',0))*2+u.get('cache_read',0)*.2+u['output']*10)/1e6 if 'input' in u and 'output' in u else None
        ctrf=p.parent/'ctrf.json'
        startup_error=False
        if m['observed']=='error' and ctrf.exists():
            tests=load(ctrf)['results']['tests'];startup_error=bool(tests and 'socket path' in tests[0].get('message','') and u.get('requests')==0)
        browser_timing.append({'scenario':m['scenario'],'variant':m['variant'],'repetition':m['rep'],'observed':m['observed'],'wallS':m['wallMs']/1000,'costUsd':cost,'usage':u,'model':m['model'],'lane':m['lane'],'host':m['loadAverage'],'attempt':1 if phase=='runs' else 2,'environmentStartupError':startup_error,'usableTiming':not startup_error and m['observed'] in ('pass','fail') and u.get('requests',0)>0})
usable=[r for r in browser_timing if r['usableTiming']]
startup=[r for r in browser_timing if r['environmentStartupError']]
retried=[r for r in browser_timing if r['attempt']==2]
timing_stats={'plannedN':12,'observedN':len({r['scenario'] for r in browser_timing}),'attempts':len(browser_timing),'usableN':len(usable),'startupErrors':len(startup),'environmentReruns':len(retried),'rounds':1,'version':'original','toolVersion':'1.0.12','concurrency':2,'records':browser_timing}
data['browserUseTimingOnly']=timing_stats
if usable:
    times=[r['wallS'] for r in usable];timing_stats.update(medianWallS=statistics.median(times),p90WallS=sorted(times)[math.ceil(len(times)*.9)-1],maxWallS=max(times))
if usable:
    paired=[]
    for tool,name in [('open-qa','Program-flow agent'),('open-qa-replay','YAML replay'),('playwright','Playwright L0')]:
        selected=[r for r in data['runs'] if r['tool']==tool and r['version']=='original' and r['repetition']==1 and r['observed'] in ('pass','fail') and r['scenario'] in {b['scenario'] for b in usable}]
        if selected:paired.append({'tool':name,'n':len(selected),'medianWallS':statistics.median(r['wall_s'] for r in selected)})
    paired.append({'tool':'Browser Use 1.0.12','n':len(usable),'medianWallS':timing_stats['medianWallS']})
    data['originalOnlyTimingComparison']=paired
atomic(out/'openqa.json',json.dumps(data,indent=2,ensure_ascii=False)+'\n')
lines = [
    '# Benchmark results',
    '',
    '| Tool | Runs | Detected | False alarms | Errors |',
    '| --- | ---: | ---: | ---: | ---: |',
]
for tool, stats in sorted(tables.items()):
    rounds = data['rounds'][tool]
    lines.append(f"| {tool} | {stats['runs']} | {stats['tp']}/{rounds['sensitivityDenominator']} | "
                 f"{stats['fp']}/{rounds['specificityDenominator']} | {stats['error']} |")
atomic(out/'summary.md', '\n'.join(lines) + '\n')
