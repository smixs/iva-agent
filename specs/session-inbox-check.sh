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
if ! java -version >/dev/null 2>&1; then
  for jbin in /opt/homebrew/opt/openjdk/bin /opt/homebrew/opt/openjdk@25/bin /opt/homebrew/opt/openjdk@21/bin; do
    if [ -x "$jbin/java" ]; then PATH="$jbin:$PATH"; export PATH; break; fi
  done
fi
META=$(mktemp -d) || exit 2
trap 'rm -rf "$META"' EXIT
ok=0; failed=0
check() { # config expected group; expected: none | <Invariant>
  cfg=$1; expect=$2; group=$3; run="$META/$cfg"; log="$run.log"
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
check SessionInbox              none               code
check SessionInbox-durable-inbox none              code
check SessionInbox-eve          none               eve
check SessionInbox-crash        NoLoss             witness
check SessionInbox-coalesce     Coalesced          witness
check SessionInbox-steer        SteerPreempts      witness
check SessionInbox-nopolicy     SteerCancelsActive witness
check SessionInbox-nochain      OneAtATime         witness
check SessionInbox-steerjump    FifoOrder          witness
check SessionInbox-pushlate     NoLoss             witness
check SessionInbox-restart-busy NoLoss             witness
check SessionInbox-requeue      NoDoubleTurn       witness
check SessionInbox-nosteer      SteerCancelsActive witness
echo "session-inbox-check: $ok ok, $failed failed"
[ "$failed" -eq 0 ]
