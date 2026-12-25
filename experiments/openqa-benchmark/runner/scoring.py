"""Pre-registered scoring. Input consists of executed attempts only."""
from collections import Counter, defaultdict
from math import ceil, sqrt
from statistics import median
from pathlib import Path
import json

ROOT = Path(__file__).resolve().parent
STEPS = {
    'bookstack': dict(create_book=7, update_book=8, create_sort_rule=7,
                      delete_book=4, search=3, settings=4),
    'invoiceninja': dict(create_invoice=6, view_quote_details=2, stop_recurring_invoice=5,
                         disable_quotes_module=6, view_invoice_details=2, view_products=1)
}
VERSIONS = ('original', 'mutant', 'benign')

def classify(row):
    step = STEPS[row['app']][row['scenario']]
    version = row['version']
    assert version in VERSIONS
    verdict = row['verdict']
    if verdict not in ('passed', 'failed'):
        return 'error'
    if version != 'mutant':
        return 'correct_pass' if verdict == 'passed' else 'false_alarm'
    if verdict == 'passed':
        return 'miss'
    if not isinstance(row.get('failed_step'), int) or row['failed_step'] < 1:
        raise ValueError('Mutant failure needs verified one-based step')
    return 'detected' if row['failed_step'] >= step else 'early_failure'

def interval(k,n):
    if not n: return dict(k=k,n=n,rate=None,wilson95=None)
    p=k/n
    z=1.959963984540054
    d=1+z*z/n
    center=(p+z*z/(2*n))/d
    delta=z*sqrt(p*(1-p)/n+z*z/(4*n*n))/d
    return dict(k=k,n=n,rate=p,wilson95=[max(0,center-delta),min(1,center+delta)])

def price(usage):
    # Pi reports noncached input and cache reads separately.
    return (2*(usage['inputTokens']+usage.get('cacheWriteTokens',0))
            + .2*usage.get('cacheReadTokens',0)+10*usage['outputTokens'])/1e6

def summarize(rows):
    groups=defaultdict(list)
    counts=Counter()
    cross=defaultdict(Counter)
    for r in rows:
        key=(r['app'],r['scenario'],r['version'])
        status=classify(r)
        groups[key].append((r,status))
        counts[status]+=1
        if r['verdict']!='passed':
            # A coincident late failure meets the detection rule. Cause is separately adjudicated.
            cross[r.get('adjudicated_cause') or 'unreviewed'][r.get('classifier') or 'unclassified']+=1
    per={}
    effective=0
    consistent=triples=0
    for app,scenarios in STEPS.items():
        for scenario in scenarios:
            cell={}
            for version in VERSIONS:
                group=groups[app,scenario,version]
                outcomes=[v for _,v in group]
                assert len({r['n'] for r,_ in group})==len(group)<=3
                cell[version]={'counts':dict(Counter(outcomes)), 'correct':sum(v in ('correct_pass','detected') for v in outcomes),'executed':len(group)}
                if len(group)==3:
                    triples+=1
                    consistent+=len(set(outcomes))==1 and 'error' not in outcomes
            eligible=cell['original']['correct']>=2
            effective+=eligible*cell['mutant']['correct']
            per[app+'/'+scenario]={**cell,'effective_eligible':eligible}
    bug=counts['detected']+counts['early_failure']+counts['miss']
    clean=counts['correct_pass']+counts['false_alarm']
    durations=sorted(r['wall_seconds'] for r in rows)
    costs=[r.get('cost_usd') for r in rows]
    spent=sum(costs) if costs and all(x is not None for x in costs) else None
    return dict(counts=dict(counts),executed=len(rows),planned=108,
        sensitivity=interval(counts['detected'],bug),specificity=interval(counts['correct_pass'],clean),
        effective_detections=effective,effective_sensitivity=interval(effective,bug),
        consistency=interval(consistent,triples), duration_seconds=None if not durations else
        dict(median=median(durations),p90=durations[ceil(.9*len(durations))-1],maximum=max(durations)),
        cost_usd=spent,cost_per_effective_detection=spent/effective if spent is not None and effective else None,
        per_scenario=per,classifier_by_reviewed_cause=dict(cross))
