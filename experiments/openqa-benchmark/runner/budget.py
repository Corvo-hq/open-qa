import os
import json
from pathlib import Path
base=Path(os.environ['OQA_WORKDIR']).resolve()
def cost(s):
    return ((s.get('inputTokens',0)+s.get('cacheWriteTokens',0))*2+s.get('cacheReadTokens',0)*.2+s.get('outputTokens',0)*10)/1e6
def total():
    ledger=base/'author'/'trials.tsv'
    author=0
    if ledger.exists():
        for line in ledger.read_text().splitlines():
            fields=line.split('\t')
            if len(fields)<6: continue
            try: u=json.loads(fields[5])
            except ValueError: continue
            if isinstance(u,dict): author+=cost(u)
    other=json.loads((base/'additional-cost.json').read_text()) if (base/'additional-cost.json').exists() else 0
    ours=0
    for p in list((base/'scratch').glob('*/usage.json'))+list((base/'scratch/through-harness').glob('*/*/*/*/*/usage.json'))+list((base/'owen/results/runs').glob('*/*/*/*/*/usage.json'))+list((base/'recordings').glob('**/usage.json'))+list((base/'browser-use-timing/runs').glob('*/*/*/*/*/usage.json'))+list((base/'browser-use-timing/retries').glob('*/*/*/*/*/usage.json')):
        u=json.loads(p.read_text())
        if u.get('costUsd') is not None: ours+=u['costUsd']
        elif 'input' in u: ours+=((u['input']-u.get('cache_read',0))*2+u.get('cache_read',0)*.2+u['output']*10)/1e6
    live=sum(json.loads(p.read_text())['usd'] for p in (base/'reservations').glob('*.json'))
    token_total=author+ours+other+live
    gateway=json.loads((base/'gateway-spend.json').read_text())['spend'] if (base/'gateway-spend.json').exists() else None
    round2=base/'audits/agent-2-budget-authorized.json'
    launch_limit=(39.0 if (base/'audits/live-budget-guard').exists() else 39.5) if round2.exists() else 35.0
    return dict(launchLimit=launch_limit,round2ProjectionLimit=39.5,hardLimit=40.0,author=author,runner=ours,additional=other,live=live,token_total=token_total,gateway=gateway,total=max(token_total,gateway or 0))
if __name__=='__main__':print(json.dumps(total()))
