"""Require the same failed check and separately confirm the mutated DOM in the second run."""
import os
import json,gzip,re
from pathlib import Path
base=Path(os.environ['OQA_WORKDIR']).resolve()
def nodes(obj):
    if isinstance(obj,dict):
        yield obj
        for v in obj.values():yield from nodes(v)
    elif isinstance(obj,list):
        for v in obj:yield from nodes(v)
def visible_text(node):
    return ' '.join(x.get('textContent','').strip() for x in nodes(node) if x.get('type')==3 and x.get('textContent','').strip())
def assertions(p):
    return [e['condition'] for e in map(json.loads,p.read_text().splitlines()) if e['kind']=='expect_result' and e.get('result',{}).get('passed') is False]
def observed(scenario,tree):
    tags=lambda name:[v for v in tree if v.get('tagName')==name]
    cards=[(v.get('attributes',{}).get('href',''),visible_text(v)) for v in tags('a') if 'grid-card' in v.get('attributes',{}).get('class','')]
    links=[visible_text(v) for v in tags('a')]
    sections=[visible_text(v).strip() for v in tags('h1')]
    tx=' '.join(x.get('textContent','').strip() for x in tree if x.get('type')==3 and len(x.get('textContent',''))<320)
    if scenario=='create_book':return any('New Book' in t and 'Bad Description' in t for h,t in cards)
    if scenario=='update_book':return any('Book2' in t and 'Updated Book Description' in t for h,t in cards)
    if scenario=='delete_book':return any(h.endswith('/books/book-duplicate') for h,t in cards) and any(h.endswith('/books/book') for h,t in cards)
    if scenario=='search':return any('Page 3' in t for t in links) and 'Book2' in sections
    if scenario=='create_sort_rule':return 'New Sort Rule' in tx and 'Name - Alphabetical (Desc)' in tx
    if scenario=='settings':return 'Sorting' in sections and bool(links) and 'Create Sort Rule' not in links+[visible_text(v) for v in tags('button')]
    if scenario=='disable_quotes_module':return all(t in tx for t in ('Dashboard','Expired Quotes','Upcoming Quotes'))
    if scenario=='stop_recurring_invoice':return all(t in tx for t in ('Dashboard','123456','Upcoming Recurring Invoices'))
    if scenario=='view_quote_details':return '730,000.00' in tx and 'Subtotal' in tx
    if scenario=='view_invoice_details':return '180,000.00' in tx and 'Subtotal' in tx
    if scenario=='create_invoice':return re.search(r'Subtotal\s*\$\s*20\.00',tx) is not None
    if scenario=='view_products':
        headings=[visible_text(v) for v in tags('th')]
        rows=sum(n.get('tagName')=='tr' for v in tags('tbody') for n in nodes(v))
        return 'Product' in headings and rows==10 and not re.search(r'Page \d+ of \d+',tx) and '10' not in [visible_text(v) for v in tags('option')]
for p in (base/'owen/results/runs/open-qa').glob('*/*/mutant/2/meta.json'):
    m=json.loads(p.read_text());d=p.parent
    if m['observed']!='fail' or (d/'cause.json').exists() or m.get('failedStep')!=m['bugStep']:continue
    reference=d.parent/'1'
    # The first-round causes came from independent manual adjudication.
    # Keep later cases pending when the adjudicator has no reviewed reference.
    if not all(path.is_file() for path in (reference/'cause.json', reference/'run/events.ndjson', d/'run/events.ndjson')):
        continue
    reviewed=json.loads((reference/'cause.json').read_text())
    if reviewed['truth']!='product-bug':continue
    expected=assertions(reference/'run/events.ndjson')
    actual=assertions(d/'run/events.ndjson')
    if not expected or not all(x in actual for x in expected):continue
    for f in sorted((d/'run/stage/views/web').glob('*.gz'),reverse=True):
        found=any(observed(m['scenario'].split('/')[1],list(nodes(json.loads(line)))) for line in gzip.open(f,'rt'))
        if found:
            source=reviewed['evidence'].split(' The product classified')[0]
            (d/'cause.json').write_text(json.dumps({'truth':'product-bug','evidence':f'Round 2 recorded DOM {f.name} independently matches the reviewed defect and same failed requirement as round 1. Reference evidence: {source}'}));break
