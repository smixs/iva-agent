#!/bin/sh
# SessionInbox.tla под TLC с проверкой ожиданий (R280-B INBOX, T2338): входящий ящик сессии
# iva-core и догоняющие сообщения. Скилл: specs/skills/iva-verify-inbox/SKILL.md.
# Три группы конфигураций:
#   код      — iva-core на коммите сверки: без ошибок;
#   находка  — то же поведение кода нарушает обещание eve (F1–F4 в
#              docs/state-machines/findings/inbox.md): ожидается именно этот инвариант;
#   свидетель — сломанный вариант кода: инвариант, который на коде держится, обязан упасть.
# SessionInbox-eve — опорная семантика eve: все обещания выполнимы вместе.
# Любой сбой TLC или несовпадение ожидания — ненулевой выход. LOG_DIR=<папка> сохраняет логи
# (контрпримеры) для чтения скиллом /statechart.
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "session-inbox-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
META=$(mktemp -d) || exit 2
trap 'rm -rf "$META"' EXIT
ok=0; failed=0
check() { # group config expected; expected: none | <Invariant>
  group=$1; cfg=$2; expect=$3; run="$META/$cfg"; log="$run.log"
  cp "$cfg.cfg" "$run.cfg"
  "$TLC" -workers 1 -deadlock -metadir "$run.states" -config "$run.cfg" SessionInbox.tla >"$log" 2>&1
  code=$?
  valid=false
  tlc_expect "$log" "$code" "$run.cfg" "$expect" && valid=true
  states=$(sed -n 's/.* \([0-9,]*\) distinct states found.*/\1/p' "$log" | tail -1)
  if [ "$valid" = true ]; then
    if [ "$got" = none ]; then echo "OK [$group] $cfg: no error ($states distinct states)"
    else echo "OK [$group] $cfg: $got violated (expected)"; fi
    ok=$((ok+1))
  else
    echo "FAIL [$group] $cfg: got '${got:-error}', expected '$expect'"; sed -n '/^Error:/,+3p' "$log" | head -8
    failed=$((failed+1))
  fi
}
check code      SessionInbox              none
check eve       SessionInbox-eve          none
check finding   SessionInbox-crash        NoLoss
check finding   SessionInbox-coalesce     Coalesced
check finding   SessionInbox-steer        SteerPreempts
check finding   SessionInbox-nopolicy     SteerCancelsActive
check witness   SessionInbox-nochain      OneAtATime
check witness   SessionInbox-steerjump    FifoOrder
check witness   SessionInbox-pushlate     NoLoss
check witness   SessionInbox-restart-busy NoLoss
check witness   SessionInbox-requeue      NoDoubleTurn
check witness   SessionInbox-nosteer      SteerCancelsActive
echo "session-inbox-check: $ok ok, $failed failed"
[ "$failed" -eq 0 ]
