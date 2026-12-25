import os,pathlib,json,sys
from budget import total
base=pathlib.Path(os.environ['OQA_WORKDIR']).resolve()
# Per-process cumulative live receipts make simultaneous workers visible to the spending check.
label,usd=sys.argv[1:]
ledger=base/'reservations';ledger.mkdir(exist_ok=True)
p=ledger/(label+'.json')
tmp=p.with_suffix('.next')
tmp.write_text(json.dumps({'usd':float(usd)}));tmp.replace(p)
# New launches stop at $35. For runs already in flight, retain $1 of headroom for concurrent outstanding responses.
if total()['total']>=39:
    (base/'audits/live-budget-guard').touch()
    sys.exit(39)
