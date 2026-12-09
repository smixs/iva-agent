#!/bin/sh
# Лимит сессии, свёртка и ротация в iva-core (скилл specs/skills/iva-verify-limit-compaction).
# Одна команда: AcpCompactionRotation.tla и TurnLimitCompaction.tla под TLC с ожиданием
# по каждому конфигу и повтор находок на настоящем коде iva-core (limit-compaction-replay.mjs).
# OK — итог совпал с ожиданием (зелёное или ожидаемое красное). FAIL — не совпал.
# FIXED — находка больше не воспроизводится: перенесите инвариант в рабочий конфиг и обновите скилл.
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "limit-compaction-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
if ! java -version >/dev/null 2>&1; then
  for jbin in /opt/homebrew/opt/openjdk/bin /opt/homebrew/opt/openjdk@25/bin /opt/homebrew/opt/openjdk@21/bin; do
    if [ -x "$jbin/java" ]; then PATH="$jbin:$PATH"; export PATH; break; fi
  done
fi
WORKERS=${TLC_WORKERS:-2}
META=$(mktemp -d) || exit 2
trap 'rm -rf "$META"' EXIT
failed=0

check() { # spec config expected [-deadlock]
  spec=$1; cfg=$2; expect=$3; dlflag=${4:-}
  log="$META/$cfg.log"
  # shellcheck disable=SC2086
  "$TLC" -workers "$WORKERS" $dlflag -metadir "$META/$cfg.states" -config "$cfg.cfg" "$spec.tla" >"$log" 2>&1
  code=$?
  if tlc_expect "$log" "$code" "$cfg.cfg" "$expect" ""; then
    if [ "$got" = none ]; then
      dist=$(sed -n 's/.* \([0-9,]*\) distinct states found.*/\1/p' "$log" | tail -1)
      if [ -n "$dlflag" ]; then dl="deadlock check off"; else dl="deadlock check on"; fi
      echo "OK $cfg: no error (${dist:-?} distinct states, $dl)"
    else
      echo "OK $cfg: $got violated (expected, exit $code)"
    fi
  else
    echo "FAIL $cfg: exit $code, got '${got:-error}', expected '$expect'"
    sed -n '/^Error/,$p' "$log" | head -40
    failed=1
  fi
}

A=AcpCompactionRotation
# Код iva-core как есть: инварианты, которые он держит, живость и отсутствие тупиков.
check $A $A none
# Обещания eve включены: все девять инвариантов держатся.
check $A $A-eve none
# Находки на коде как есть (красное ожидаемо; при починке кода станет FAIL — см. скилл).
check $A $A-finding-stale-checkpoint CoreKeepsNewestCheckpoint -deadlock
check $A $A-finding-compact-overlap SingleCompactionPerSession -deadlock
check $A $A-finding-limit-no-text LimitTurnEndsWithText -deadlock
# Мутанты: каждый ломает одну защиту кода и обязан дать контрпример.
check $A $A-no-atomic-store NoContextLoss -deadlock
check $A $A-no-bg-guard SingleCompactionPerSession -deadlock
check $A $A-early-erase-summary PendingSummaryDurableUntilDelivered -deadlock
check $A $A-intervening-wipes-summary PendingSummaryDurableUntilDelivered -deadlock
check $A $A-persist-bg-flag NoZombieBgInFlight -deadlock
check $A $A-no-epoch-sync RotationAfterCompactionOrThreshold -deadlock
check $A $A-no-threshold-rotation RotationAfterCompactionOrThreshold -deadlock
check $A $A-stale-lock PostRestartTurnCompletes -deadlock

T=TurnLimitCompaction
# Обещание eve (лимит сессии с паузой и грантом) и режим iva-core (лимита нет).
check $T $T none -deadlock
check $T $T-hide-usage HiddenUsageIsRecorded -deadlock
check $T $T-lose-grant GrantSurvivesCancel -deadlock
check $T $T-iva-core none -deadlock
check $T $T-iva-core-hide-usage HiddenUsageIsRecorded -deadlock
check $T $T-iva-core-session-cap NeverParkedOnSessionLimit -deadlock

# Повтор на настоящем коде iva-core.
if ! command -v node >/dev/null 2>&1; then
  echo "FAIL replay: node not found (нужен Node 23.6+)"; failed=1
else
  out="$META/replay.out"
  if node limit-compaction-replay.mjs >"$out" 2>&1; then
    for want in "FINDING CoreKeepsNewestCheckpoint" "FINDING LimitTurnEndsWithText" \
                "FINDING PriorCheckpointWhole" "FINDING EveryOlderMessageSummarized" \
                "HOLDS ShortConversationControl"; do
      id=${want#* }
      line=$(grep -E "^(FINDING|HOLDS) $id:" "$out" | head -1)
      case "$line" in
        "$want:"*) echo "OK replay $line" ;;
        HOLDS*) echo "FIXED replay $line"; failed=1 ;;
        *) echo "FAIL replay $id: ${line:-no result}"; failed=1 ;;
      esac
    done
  else
    echo "FAIL replay: node exited with error"; cat "$out"; failed=1
  fi
fi

[ "$failed" -eq 0 ] && echo "limit-compaction-check: all expectations met" || echo "limit-compaction-check: FAILED"
exit "$failed"
