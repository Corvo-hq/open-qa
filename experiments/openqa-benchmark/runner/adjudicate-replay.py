"""Compare an actual failed YAML check with its own recorded page before assigning a cause."""
import os
from pathlib import Path
import gzip,json,re
base=Path(os.environ['OQA_WORKDIR']).resolve()
def nodes(obj):
    if isinstance(obj,dict):
        yield obj
        for v in obj.values():yield from nodes(v)
    elif isinstance(obj,list):
        for v in obj:yield from nodes(v)
def label(node):
    return ' '.join(n.get('textContent','').strip() for n in nodes(node) if n.get('type')==3 and n.get('textContent','').strip())
for p in (base/'owen/results/runs/open-qa-replay').glob('*/*/mutant/*/meta.json'):
    m=json.loads(p.read_text())
    if (p.parent/'cause.json').exists() or m['observed']!='fail' or m.get('failedStep')!=m['bugStep']:continue
    run=p.parent/'run'; events=[json.loads(s) for s in (run/'events.ndjson').read_text().splitlines()]
    cond=[e['condition'] for e in events if e['kind']=='expect_result' and e.get('result',{}).get('passed') is False and e['step']=='s'+str(m['bugStep'])]
    if not cond:continue
    name=m['scenario'].split('/')[1];reason=None
    for f in sorted((run/'stage/views/web').glob('*.gz'),reverse=True):
        for line in gzip.open(f,'rt'):
            tree=list(nodes(json.loads(line)))
            if name=='search' and any('Page 1' in c.get('name','') for c in cond):
                links=[(v.get('attributes',{}).get('href',''),label(v)) for v in tree if v.get('tagName')=='a']
                if any('/books/book2/' in href and 'Page 3' in txt for href,txt in links):
                    reason='The s3 check expects a Page 1 link, while the recorded Book2 content link is named Page 3.'
            if name=='settings' and any(c.get('name')=='Create Sort Rule' for c in cond):
                headings=[label(v) for v in tree if v.get('tagName')=='h1']
                controls=[label(v) for v in tree if v.get('tagName') in ('a','button')]
                if 'Sorting' in headings and controls and 'Create Sort Rule' not in controls:
                    reason='The s4 check expects Create Sort Rule. The recorded Sorting page has no link or button with that name.'
            if name in ('create_book','update_book'):
                expected='New Book New Book Description' if name=='create_book' else 'Updated Book Updated Book Description'
                title,desc=('New Book','Bad Description') if name=='create_book' else ('Book2','Updated Book Description')
                if any(c.get('name')==expected for c in cond):
                    cards=[label(v) for v in tree if v.get('tagName')=='a' and 'grid-card' in v.get('attributes',{}).get('class','')]
                    if any(title in title_desc and desc in title_desc for title_desc in cards):
                        reason=f"The typed check expects {expected}. The same formal run's recorded grid card shows {title} with {desc}."
            if reason:
                (p.parent/'cause.json').write_text(json.dumps({'truth':'product-bug','evidence':f'{f.name}: {reason}'}))
                break
        if reason:break
