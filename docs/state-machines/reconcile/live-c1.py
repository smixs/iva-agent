# Живые следы для RECONCILE.md (T2381). Только чтение файлов Ивы на c1, ничего не пишет.
# Запуск с mini: ssh c1 python3 - < docs/state-machines/reconcile/live-c1.py
import collections
import glob
import json
import os

DATA = os.path.expanduser("~/iva/data")
CORE_FROM = "2026-12-08T10:34:28Z"  # первый старт iva-core на c1 (до него — eve, сессии wrun_)
MCP_FIX = "2026-12-09T00:03:00Z"  # выкладка 5f64fd4a (T2369)
SKILL_FIX = "2026-12-09T00:10:05Z"  # выкладка cd23e7e0 (T2368)
CHAT = "iva_1491e2fb9e2347f6bb6169a98d2ff669"


def rows(day):
    for line in open(f"{DATA}/trace/{day}.jsonl", encoding="utf-8"):
        try:
            yield json.loads(line)
        except ValueError:
            pass


trace = [r for d in ("2026-12-07", "2026-12-08", "2026-12-09") for r in rows(d)]
eng = lambda r: "core" if r.get("session", "").startswith("iva_") else ("eve" if r.get("session", "").startswith("wrun_") else "-")

print("## T1 события по движку (trace 07–09.12)")
want = ["session.started", "message.received", "input.requested", "input.resolved", "turn.cancelled",
        "step.failed", "turn.failed", "session.failed", "reasoning.completed", "turn.completed"]
cnt = collections.Counter((eng(r), r.get("name")) for r in trace if r.get("kind") == "eve")
for n in want:
    print(f"{n}: eve={cnt[('eve', n)]} core={cnt[('core', n)]}")
st = collections.Counter(("core" if r["ts"] >= CORE_FROM else "eve") for r in trace if r.get("kind") == "status")
print(f"status edit: eve={st['eve']} core={st['core']}")
stop = [r["ts"] for r in trace if r.get("kind") == "stop"]
print("stop requested:", stop)
for r in trace:
    if r.get("name") == "input.requested":
        print("input.requested", r["ts"], r["session"], r["turn"])

print("## T2 load_skill и connection_search на iva-core")
for tool, fix in (("load_skill", SKILL_FIX), ("connection_search", MCP_FIX)):
    for side in ("before", "after"):
        res = [r for r in trace if r.get("name") == "action.result" and r["data"].get("toolName") == tool
               and eng(r) == "core" and ((r["ts"] < fix) == (side == "before"))]
        if tool == "load_skill":  # пустое тело: в ответе нет поля content, только name/description/files
            empty = [r for r in res if '"content"' not in r["data"].get("result", "")
                     and not r["data"].get("result", "").endswith("[truncated]")]
            withfiles = [r["ts"] for r in empty if '"files":["' in r["data"].get("result", "")]
            print(f"load_skill {side}: empty with file names only: {len(withfiles)} e.g. {withfiles[:1]}")
        else:
            empty = [r for r in res if '"matches":[]' in r["data"].get("result", "").replace(" ", "")]
        ex = empty[0]["ts"] if empty else (res[0]["ts"] if res else "-")
        print(f"{tool} {side}: calls={len(res)} empty={len(empty)} example={ex}")

print("## T3 порядок: session.waiting против outbox delivered (Telegram)")
for side in ("eve", "core"):
    waits = {(r["session"], r["turn"]): r["ts"] for r in trace if r.get("name") == "session.waiting" and eng(r) == side
             and r.get("source") == "channel:telegram"}
    outs = collections.defaultdict(list)
    for r in trace:
        if r.get("kind") == "outbox" and r.get("name") == "delivered" and eng(r) == side:
            outs[(r["session"], r["turn"])].append(r["ts"])
    before = [k for k, w in waits.items() if outs.get(k) and w < min(outs[k])]
    print(f"{side}: turns={len(waits)} with delivery={sum(1 for k in waits if outs.get(k))} waiting_before_delivery={len(before)}")
    for k in sorted(before)[-1:]:
        print("  e.g.", k, "waiting", waits[k], "delivered", min(outs[k]))
# D8: зазор между session.waiting прошлого хода и turn.started следующего в той же сессии Telegram
seq = collections.defaultdict(list)
for r in trace:
    if eng(r) == "core" and r.get("source") == "channel:telegram" and r.get("name") in ("turn.started", "session.waiting"):
        seq[r["session"]].append((r["ts"], r["name"]))
gaps = []
for s, evs in seq.items():
    evs.sort()
    for (t1, n1), (t2, n2) in zip(evs, evs[1:]):
        if n1 == "session.waiting" and n2 == "turn.started":
            from datetime import datetime
            f = lambda t: datetime.fromisoformat(t.replace("Z", "+00:00"))
            gaps.append(((f(t2) - f(t1)).total_seconds(), s[:12], t2))
print("D8 min gaps waiting->next turn.started (s):", sorted(gaps)[:2])
for r in trace:
    if r.get("source") == "restart-notice":
        print("restart-notice", r["ts"], r["data"].get("text", "")[:90].replace("\n", " "))

print("## S1 файлы сессий")
files = sorted(glob.glob(f"{DATA}/sessions/iva_*.json"))
reset = []
for f in files:
    d = json.load(open(f, encoding="utf-8"))
    types = collections.Counter(e.get("type") for e in d.get("events", []))
    steps = [e["data"].get("steps") for e in d.get("events", []) if e.get("type") == "turn.completed"]
    modes = collections.Counter((e.get("data") or {}).get("mode") for e in d.get("events", []) if e.get("type") == "compaction.requested")
    if d.get("status") == "reset":
        reset.append((os.path.basename(f), bool((d.get("compaction") or {}).get("pendingSummary"))))
    bad = {k: types[k] for k in ("session.started", "message.received", "step.failed", "turn.failed", "session.failed", "input.requested") if types[k]}
    print(os.path.basename(f), d.get("status"), d.get("channelKind"), d.get("createdAt"), "events", len(d.get("events", [])),
          "first", (d.get("events") or [{}])[0].get("type"), "maxSteps", max(steps or [0]), "modes", dict(modes), "bad", bad)
print(f"status=reset files: {len(reset)}, with pendingSummary: {sum(1 for _, p in reset if p)}; e.g. {reset[:1]}")

print("## S2 живая сессия чата", CHAT)
d = json.load(open(f"{DATA}/sessions/{CHAT}.json", encoding="utf-8"))
ev, ms = d["events"], d["messages"]
print("created", d["createdAt"], "events", len(ev), "ev[0]", json.dumps(ev[0]["data"], ensure_ascii=False))
ss = next(e for e in ev if e["type"] == "step.started")
print("step.started data:", json.dumps(ss["data"], ensure_ascii=False)[:200])
c0 = ms[0]["content"] if isinstance(ms[0]["content"], str) else json.dumps(ms[0]["content"], ensure_ascii=False)
print("messages[0] role", ms[0]["role"], "chars", len(c0), "starts", c0[:40].replace("\n", " "))
print("compaction:", {k: v for k, v in d["compaction"].items() if k != "pendingSummary"})
for e in ev:
    if e["type"] == "compaction.completed":
        print("  compaction.completed", e["timestamp"], json.dumps(e["data"], ensure_ascii=False)[:160])
hits = [i for i, m in enumerate(ms) if "h-56e166, 2026" in json.dumps(m["content"], ensure_ascii=False)]
print("messages with 'h-56e166, 2026':", hits)
print("auth.initiator iva_session_limit_auto_continue:", d["auth"]["initiator"]["attributes"].get("iva_session_limit_auto_continue"))
print("channelState hitlCallbacks:", d["channelState"].get("hitlCallbacks"), "nextHitlCallbackId:", d["channelState"].get("nextHitlCallbackId"))

print("## H helpers.json")
h = json.load(open(f"{DATA}/helpers.json", encoding="utf-8"))
for r in h.get("rows", []):
    print(r.get("id"), r.get("status"), "deliveredAt", r.get("deliveredAt"), "finishedAt", r.get("finishedAt"))

print("## C continuations.json")
c = json.load(open(f"{DATA}/sessions/continuations.json", encoding="utf-8"))
m = c.get("map", c) if isinstance(c, dict) else {}
per = collections.Counter(v if isinstance(v, str) else json.dumps(v) for v in m.values())
print("tokens", len(m), "sessions", len(per), "max tokens per session", max(per.values() or [0]))

print("## A инструменты и окружение")
calls = collections.Counter(r["data"].get("toolName") for r in trace if r.get("name") == "action.result" and eng(r) == "core")
print("tool calls (iva-core):", dict(calls.most_common()))
print("agent/extensions exists:", os.path.exists(os.path.expanduser("~/iva/current/agent/extensions")))
for f in ("~/iva/.env", "~/iva/current/.env"):
    p = os.path.expanduser(f)
    if os.path.exists(p):
        print(f, [l.strip() for l in open(p, encoding="utf-8") if l.startswith("MODEL_PROVIDER=")])
bound = {r["turn"]: r["data"].get("updateKey") for r in trace if r.get("kind") == "turn" and r.get("session") == CHAT}
print("chat turn bound:", dict(sorted(bound.items())))
print("auth.initiator.message_id:", d["auth"]["initiator"]["attributes"].get("message_id"),
      "auth.current.message_id:", d["auth"]["current"]["attributes"].get("message_id"))
hs = [(r["ts"], r["name"], r["data"].get("toolName"), (r["data"].get("args") or [{}])) for r in trace
      if eng(r) == "core" and r.get("name") == "actions.requested" and any(a.get("toolName") == "helper" for a in r["data"].get("actions", []))]
print("helper starts:", [(t, a) for t, _, _, a in hs][:3])
print("helper finished:", [r["ts"] for r in trace if r.get("kind") == "helper" and r.get("name") == "finished"])
from datetime import datetime
ts = lambda t: datetime.fromisoformat(t.replace("Z", "+00:00"))
starts, dur, steps = {}, [], collections.Counter()
for r in trace:
    if eng(r) != "core":
        continue
    k = (r["session"], r["turn"])
    if r.get("name") == "turn.started":
        starts[k] = r["ts"]
    elif r.get("name") == "turn.completed" and k in starts:
        dur.append(((ts(r["ts"]) - ts(starts[k])).total_seconds(), r.get("source"), k[0][:12], k[1]))
        steps[(r.get("data") or {}).get("steps")] += 1
dur.sort()
tg = [d for d, s, _, _ in dur if s == "channel:telegram"]
print("turn.completed steps (iva-core):", dict(steps))
print("turn durations s: n", len(dur), "max", dur[-1] if dur else None,
      "telegram median", tg[len(tg) // 2] if tg else None, "telegram n", len(tg))
