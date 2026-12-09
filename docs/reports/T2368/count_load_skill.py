#!/usr/bin/env python3
"""Подсчёт ответов load_skill по журналам сессий Ивы (только чтение).

Пусто = в результате нет непустого поля content (так считал pi 09.12 для R283).
Вызов: python3 count_load_skill.py [каталог sessions] [--since ISO] [--until ISO]
"""
import argparse
import glob
import json
import os
from collections import defaultdict

ap = argparse.ArgumentParser()
ap.add_argument("dir", nargs="?", default=os.path.expanduser("~/iva/data/sessions"))
ap.add_argument("--since", default="")
ap.add_argument("--until", default="")
args = ap.parse_args()

total = empty = 0
files = 0
per = defaultdict(lambda: [0, 0])
for path in sorted(glob.glob(os.path.join(args.dir, "iva_*.json"))):
    try:
        with open(path, encoding="utf-8") as fh:
            rec = json.load(fh)
    except (OSError, ValueError):
        continue
    names = {}
    seen = False
    for ev in rec.get("events") or []:
        ts = ev.get("timestamp") or ""
        if args.since and ts < args.since:
            continue
        if args.until and ts > args.until:
            continue
        data = ev.get("data") or {}
        if ev.get("type") == "actions.requested":
            for a in data.get("actions") or []:
                if a.get("toolName") == "load_skill":
                    names[a.get("callId")] = (a.get("input") or {}).get("name")
            continue
        if ev.get("type") != "action.result" or data.get("toolName") != "load_skill":
            continue
        out = data.get("output")
        if isinstance(out, dict) and out.get("fullOutputFile"):
            try:
                with open(out["fullOutputFile"], encoding="utf-8") as fh:
                    out = json.load(fh)
            except (OSError, ValueError):
                pass
        name = (out.get("name") if isinstance(out, dict) else None) or names.get(data.get("callId")) or "?"
        has_text = isinstance(out, dict) and isinstance(out.get("content"), str) and out["content"].strip() != ""
        not_found = isinstance(out, dict) and "error" in out
        seen = True
        total += 1
        per[name][0] += 1
        if not has_text and not not_found:
            empty += 1
            per[name][1] += 1
    files += seen

print(f"files_with_load_skill={files} load_skill={total} empty={empty}")
for name in sorted(per):
    n, e = per[name]
    print(f"  {name}: {n} calls, {e} empty")
