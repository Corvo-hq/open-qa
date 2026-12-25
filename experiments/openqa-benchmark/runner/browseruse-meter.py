"""Observe returned OpenAI usage without changing the request, response, or Owen's program."""
import json,os,runpy,sys
from pathlib import Path
from urllib.parse import urlsplit
import httpx
from budget import total
base=Path(os.environ['OQA_WORKDIR']).resolve()
out=Path(sys.argv[sys.argv.index('--out')+1])
target=urlsplit(os.environ['OPENAI_BASE_URL'])
reservation=base/'reservations'/('browseruse-'+str(os.getpid())+'.json')
sums={'http':0.0,'provider':0.0}
def record_cost(source,usd):
    sums[source]+=usd
    temp=reservation.with_suffix('.next')
    temp.write_text(json.dumps({'usd':max(sums.values())}));temp.replace(reservation)
from pydantic_ai.models.openai import OpenAIChatModel
original_request=OpenAIChatModel.request
async def provider_request(self,*args,**kwargs):
    if total()['total']>=39.5:raise RuntimeError('Browser Use spending threshold reached')
    result=await original_request(self,*args,**kwargs)
    u=result.usage
    cached=u.cache_read_tokens or 0
    record_cost('provider',((u.input_tokens-cached)*2+.2*cached+10*u.output_tokens)/1e6)
    return result
OpenAIChatModel.request=provider_request
def usage_document(body):
    try: record=json.loads(body)
    except (TypeError,ValueError):return
    u=record.get('usage') if isinstance(record,dict) else None
    if not isinstance(u,dict) or 'prompt_tokens' not in u:return
    cached=(u.get('prompt_tokens_details') or {}).get('cached_tokens',0) or 0
    fee=((u['prompt_tokens']-cached)*2+.2*cached+u.get('completion_tokens',0)*10)/1e6
    record_cost('http',fee)
send=httpx.AsyncClient.send
async def measured(self,request,*args,**kwargs):
    tracking=request.url.host==target.hostname and request.url.path.rstrip('/').endswith('/chat/completions')
    if tracking and total()['total']>=39.5:raise RuntimeError('Browser Use budget exhausted')
    response=await send(self,request,*args,**kwargs)
    if not tracking:return response
    if response.is_stream_consumed:
        usage_document(response.content);return response
    read=response.aiter_bytes
    async def tracked(*args,**kwargs):
        buffer=b''
        is_sse='event-stream' in response.headers.get('content-type','')
        async for chunk in read(*args,**kwargs):
            buffer+=chunk
            if is_sse:
                while b'\n' in buffer:
                    line,buffer=buffer.split(b'\n',1)
                    if line.startswith(b'data:'):usage_document(line[5:].strip())
            yield chunk
        if is_sse and buffer.startswith(b'data:'):usage_document(buffer[5:].strip())
        elif not is_sse:usage_document(buffer)
    response.aiter_bytes=tracked
    return response
httpx.AsyncClient.send=measured
script=sys.argv[1];sys.argv=sys.argv[1:]
try:runpy.run_path(script,run_name='__main__')
finally:
    if (out/'usage.json').exists():reservation.unlink(missing_ok=True)
