"""Read-only; retain counts only. Times UTC, upper bound exclusive."""
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median
import json

cut = '2026-12-14T07:12:00Z'
with (Path.home() / 'iva/data/usage.jsonl').open() as fp:
    rows = [r for line in fp if (r := json.loads(line))['ts'] < cut]
assert len(rows) == 12244, 'usage rotated or backfilled; see archived aggregate'


def key(r):
    return r['sessionId'], r['turnId'].removesuffix('#compaction')


def stats(group):
    steps = [r for r in group if r['source'] not in ('compaction', 'vision', 'memory-night')]
    calls = [r for r in group if r['source'] == 'compaction']
    by_turn = defaultdict(list)
    for r in steps:
        by_turn[key(r)].append(r)
    turns = len(by_turn)
    matched = [r for r in calls if key(r) in by_turn]
    joined = set(map(key, matched))
    data = dict(steps=len(steps), turns=turns, steps_with_hash=sum('request' in r for r in steps),
                max_step=max(r['step'] for r in steps), calls=len(calls), matched=len(matched),
                turns_with_call=len(joined), pct=round(100*len(joined)/turns, 1),
                matched_input=sum(r['in'] for r in matched), matched_output=sum(r['out'] for r in matched),
                input_per_turn=round(sum(r['in'] for r in matched)/turns),
                median_input_per_call=median(r['in'] for r in matched) if matched else None,
                over_window=sum(r['in'] > 1_000_000 for r in steps),
                joined_over_window=sum(max(r['in'] for r in by_turn[k])>1_000_000 for k in joined))
    last, pairs = {}, Counter()
    for b in steps:
        a = last.get(b['sessionId'])
        last[b['sessionId']] = b
        if not a or a['model'] != b['model'] or not all('request' in x for x in (a,b)):
            continue
        label = 'step' if key(a) == key(b) else 'turn'
        if b['step'] != (a['step']+1 if label == 'step' else 0):
            pairs['discontinuous'] += 1
            continue
        pairs[label] += 1
        for name in ['system','tools']:
            if a['request'][name] != b['request'][name]:
                pairs[label+'_'+name] += 1
                if name == 'tools' and b['request']['toolCount']==0:
                    pairs[label+'_to_zero'] += 1
                # Entire smaller input, NOT a cache miss. Exclude ACP sums.
                if a['provider'] != 'antigravity':
                    pairs[label+'_'+name+'_exposure'] += min(a['in'],b['in'])
    data['pairs'] = dict(pairs)
    for label in ('turn_system','turn_tools','step_tools'):
        exp = label+'_exposure'
        if exp in pairs:
            data[label+'_scale_per_turn'] = round(pairs[exp]/turns)
    return data


result = dict(first=rows[0]['ts'], last=rows[-1]['ts'], rows=len(rows), sources=Counter(r['source'] for r in rows))
for m in sorted(set(r['model'] for r in rows)):
    result[m] = stats([r for r in rows if r['model']==m])
for p in ['claude','codex','antigravity']:
    result[p] = stats([r for r in rows if r['provider']==p])
result['neon_last24'] = stats([r for r in rows if r['model']=='gemini-4-neon' and r['ts']>='2026-12-13T07:12:00Z'])
print(json.dumps(result, indent=2))
