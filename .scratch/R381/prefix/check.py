"""Run from the report directory. Exact UTF-8 bytes first; structural checks separately."""
import json
from pathlib import Path

root = Path('wire')


def diff(a, b, label):
    n = next(i for i, (x, y) in enumerate(zip(a, b)) if x != y)
    def piece(x):
        return x[max(0, n-21):n].decode(errors='ignore')+'|'+x[n:n+29].decode(errors='ignore')
    print(f'{label} @{n}: {piece(a)} -> {piece(b).rstrip()}')


def body(name, i):
    return (root / f'{name}-{i}.json').read_bytes()


def clean(x):
    if isinstance(x, list):
        return list(map(clean, x))
    if isinstance(x, dict):
        return {k: clean(v) for k,v in x.items() if k != 'cache_control'}
    return x


for name in ['custom','codex','claude','context','guard','compact']:
    raw = [body(name,i) for i in range(3 if name=='guard' else 5)]
    parsed = list(map(json.loads, raw))
    for i, (a,b) in enumerate(zip(raw,raw[1:])):
        diff(a,b,f'{name} {i}/{i+1}')
    if name in ('custom','codex','claude'):
        diff(raw[0],raw[3],name+' first steps 0/3')
        assert all(p['tools']==parsed[0]['tools'] for p in parsed)
    if name in ('codex','guard','compact'):
        assert all(p['prompt_cache_key']=='dialog-test' and not p['store'] for p in parsed)
        assert all(not any('id' in item or item.get('type')=='item_reference' for item in p['input']) for p in parsed)
    if name in ('custom','codex'):
        k='messages' if name=='custom' else 'input'
        for a,b in zip(parsed,parsed[1:4]):
            assert a[k]==b[k][:len(a[k])]
        assert parsed[3][k][0]!=parsed[4][k][0]
    if name=='custom':
        assert all('prompt_cache_key' not in p for p in parsed)
    if name=='context':
        assert 'mode: Reminder' in parsed[3]['messages'][0]['content']
        assert 'lab failure' in parsed[4]['messages'][0]['content']
    if name=='guard':
        assert parsed[1]['tools'] and not parsed[2].get('tools')
        diff(raw[2],body('codex',2),'guard vs normal step 2')
    if name=='compact':
        diff(raw[2],raw[4],'compact main 2/4')
        assert parsed[2]['input'][0]==parsed[4]['input'][0]
        assert 'Summary of our conversation' in str(parsed[4]['input'][1])
    if name=='claude':
        for i,p in enumerate(parsed):
            pos=[(j,k) for j,m in enumerate(p['messages']) if isinstance(m['content'],list)
                 for k,v in enumerate(m['content']) if 'cache_control' in v]
            assert pos==[([0,3,5,7,9][i],0)]
            assert [j for j,v in enumerate(p['system']) if 'cache_control' in v]==[1,2]
            assert raw[i].count(b'"cache_control"')==3
            assert 'system-reminder' not in str(p['messages'])
            if i+1<len(parsed):
                j=pos[0][0]
                assert clean(p['messages'][:j+1])==clean(parsed[i+1]['messages'][:j+1])
                assert 'cache_control' not in str(parsed[i+1]['messages'][j])
                assert (p['system']==parsed[i+1]['system']) == (i<3)
        a,b=[p['messages'][1]['content'] for p in parsed[:2]]
        assert a[0]['text'].startswith(b) and "Today's date" in a[0]['text'][len(b):]
        diff(raw[3][raw[3].index(b'"system":['):],raw[4][raw[4].index(b'"system":['):], 'Claude 3/4 relative to system key')


def lines(tag):
    return (root/f'{tag}.ndjson').read_bytes().splitlines()


def pair(a, i, b, j):
    diff(lines(a)[i-1], lines(b)[j-1], f'{a}:{i} vs {b}:{j}')


pair('acp',2,'acp',6)
pair('acp',4,'acp',8)
pair('acp',8,'acp',12)
pair('sum',4,'sum',8)
pair('sum',4,'sum',13)
pair('low',6,'sum',11)
pair('peak',16,'fallback',16)
assert lines('sum')[:4]==lines('low')[:4]
assert lines('fallback')[:15]==lines('peak')[:15]
for tag, epoch, method in [('low',0,'resume'),('sum',1,'new'),('fallback',0,'new'),('peak',0,'resume')]:
    trace=json.loads((root/f'{tag}.trace.json').read_text())
    assert trace[-1]==['turn1','epoch',epoch]
    start=[json.loads(line) for line in lines(tag) if json.loads(line)['method'] in ('session/new','session/resume')][-1]
    assert start['method']=='session/'+method
    if tag=='fallback':
        assert 'Not shorter.' in start['params']['_meta']['antigravity']['systemPrompt']['append']
print('PASS: HTTP append, keys, markers, dynamic context, tool guard, ACP controls and epochs')
