"""R284: ложные «Предыдущий ход оборвался… Повторить?» по журналу Ивы. Только чтение.

Запуск на сервере Ивы (окно задаётся явно, чтобы число повторялось):
  ssh c1 'python3 - 2026-12-02T05:28:00Z 2026-12-09T05:28:00Z' \
    < docs/state-machines/findings/r284-false-retry-count.py

Источники: трасса data/trace/*.jsonl (уведомление жнеца — source restart-notice; входящие,
привязка хода к чату, доставка ответа) и journalctl --user (перезапуск iva.service, строка
жнеца «reset for chat <id>: -> … (<сессия>)» или «stale run … for <id>:»).

Ложное уведомление: вопрос в нём — вопрос хода, на который до перезапуска уже ушёл ответ
(outbox delivered того же хода). Чат печатается хэшем ключа (sha256, 8 знаков).
"""

import glob
import hashlib
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone

DATA = os.path.expanduser(os.environ.get("IVA_DATA", "~/iva/data"))


def stamp(text):
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def norm(text):
    text = text.replace("\\", "")
    text = re.sub(r"\s+", " ", text).strip()
    return text.rstrip("…").strip()


def short(text, size=60):
    flat = re.sub(r"\s+", " ", text).strip()
    return flat if len(flat) <= size else flat[: size - 1] + "…"


def chat_hash(key):
    return hashlib.sha256(key.encode()).hexdigest()[:8]


def main():
    until = stamp(sys.argv[2]) if len(sys.argv) > 2 else datetime.now(timezone.utc)
    since = stamp(sys.argv[1]) if len(sys.argv) > 1 else until - timedelta(days=7)
    # Трасса за окно и сутки до него: ответ хода мог уйти раньше окна.
    lower = (since - timedelta(days=1)).isoformat().replace("+00:00", "Z")
    events = []
    for path in sorted(glob.glob(os.path.join(DATA, "trace", "*.jsonl"))):
        with open(path, encoding="utf-8", errors="replace") as handle:
            for line in handle:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if str(event.get("ts", "")) >= lower:
                    events.append(event)
    events.sort(key=lambda e: e.get("ts", ""))

    journal = subprocess.run(
        [
            "journalctl", "--user", "-u", "iva.service", "-u", "iva-telegram-poll.service",
            "--since", (since - timedelta(days=1)).strftime("%Y-%m-%d %H:%M:%S"),
            "--until", (until + timedelta(hours=1)).strftime("%Y-%m-%d %H:%M:%S"),
            "-o", "short-iso-precise", "--no-pager", "--utc",
        ],
        capture_output=True, text=True, check=False,
    ).stdout.splitlines()
    starts, reaps = [], []
    for line in journal:
        head = line.split(" ", 1)[0]
        try:
            at = stamp(head)
        except ValueError:
            continue
        if "Started iva.service" in line:
            starts.append(at)
        match = re.search(r"reset for chat (-?\d+): -> \S+ \(([^)]*)\)", line)
        if match:
            reaps.append((at, f"{match.group(1)}:", match.group(2)))
        match = re.search(r"stale run (?:reset failed for |)(-?\d+:\S*?):? ", line)
        if match:
            reaps.append((at, match.group(1).rstrip(":") + ":", ""))

    # Входящие владельца: ключ чата, текст, ход и доставленные ответы хода.
    inbound_text, inbound_chat, bound = {}, {}, {}
    delivered = {}
    for event in events:
        name, data = event.get("name"), event.get("data") or {}
        if event.get("source") == "telegram" and name == "received":
            inbound_text[event.get("turn")] = str(data.get("text", ""))
        elif event.get("source") == "telegram" and name == "accepted":
            inbound_chat[event.get("turn")] = str(data.get("chatKey", ""))
        elif name == "bound":
            bound[str(data.get("updateKey"))] = (event.get("session"), event.get("turn"))
        elif event.get("source") == "telegram" and name == "delivered" and data.get("ok"):
            key = (event.get("session"), event.get("turn"))
            delivered.setdefault(key, []).append(stamp(event["ts"]))

    rows = []
    for event in events:
        if event.get("source") != "restart-notice" or event.get("name") != "outbound":
            continue
        at = stamp(event["ts"])
        if not since <= at < until:
            continue
        text = str((event.get("data") or {}).get("text", ""))
        quote = re.search(r"«(.*)»\. (?:Повторить|Try again)", text, re.S)
        question = norm(quote.group(1)) if quote else ""
        restart = max((s for s in starts if s <= at), default=None)
        after_restart = restart is not None and at - restart < timedelta(minutes=2)
        reap = max((r for r in reaps if r[0] <= at + timedelta(seconds=5)
                    and at - r[0] < timedelta(minutes=2)), default=None, key=lambda r: r[0])
        chat = reap[1] if reap else ""
        cutoff = restart or at
        # Ход, чей вопрос назван: последнее входящее этого чата до перезапуска с тем же началом.
        quoted = None
        for update, body in inbound_text.items():
            if inbound_chat.get(update) != chat or update not in bound:
                continue
            first = next((e for e in events if e.get("turn") == update), None)
            if first is None or stamp(first["ts"]) >= cutoff:
                continue
            if question and norm(body)[:40] == question[:40]:
                if quoted is None or stamp(first["ts"]) > quoted[1]:
                    quoted = (update, stamp(first["ts"]))
        answered = None
        if quoted:
            answered = max((d for d in delivered.get(bound[quoted[0]], []) if d < cutoff),
                           default=None)
        rows.append({
            "notice": at, "restart": restart if after_restart else None, "chat": chat,
            "question": question, "asked": quoted[1] if quoted else None,
            "answered": answered, "session": reap[2] if reap else "",
        })

    print(f"окно: {since.isoformat()} .. {until.isoformat()}")
    print("перезапуск | чат | вопрос | вопрос принят | ответ ушёл | сброшенная сессия | вердикт")
    false = 0
    for row in rows:
        verdict = "ложное" if row["restart"] and row["answered"] else (
            "обрыв" if row["restart"] else "без перезапуска")
        false += verdict == "ложное"
        fmt = lambda t: t.strftime("%Y-%m-%dT%H:%M:%SZ") if t else "—"
        print(" | ".join([
            fmt(row["restart"]), chat_hash(row["chat"]) if row["chat"] else "—",
            short(row["question"]) or "(без цитаты)", fmt(row["asked"]),
            fmt(row["answered"]), row["session"][-8:] or "—", verdict,
        ]))
    print(f"уведомлений: {len(rows)}; после перезапуска: "
          f"{sum(1 for r in rows if r['restart'])}; ложных: {false}")


main()
