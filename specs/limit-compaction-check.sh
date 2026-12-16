#!/bin/sh
# Лимит сессии, свёртка и ротация в iva-core (скилл specs/skills/iva-verify-limit-compaction).
# Одна команда: AcpCompactionRotation.tla, TurnLimitCompaction.tla, CompactionTranscript.tla и
# CompactionFailure.tla под TLC с ожиданием по каждому конфигу и повтор находок на настоящем коде iva-core.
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

check() { # config expected [-deadlock]; модуль — имя конфига до первого дефиса
  cfg=$1; expect=$2; dlflag=${3:-}; spec=${cfg%%-*}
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

# Код iva-core как есть: инварианты, которые он держит, живость и отсутствие тупиков.
check AcpCompactionRotation none
# Бывшая находка D3 (путь TLC из 23 шагов): с T2384 свёртка перед шагом сбрасывает готовый
# фоновый пересказ, CoreKeepsNewestCheckpoint держится.
check AcpCompactionRotation-finding-stale-checkpoint none -deadlock
# Обещания eve включены: все девять инвариантов держатся.
check AcpCompactionRotation-eve none
# Бывшая находка compact-overlap (закрыта в T3523): оставлена как мутант с CompactNowWaitsBg = FALSE.
check AcpCompactionRotation-finding-compact-overlap SingleCompactionPerSession -deadlock
# Мутанты: каждый ломает одну защиту кода и обязан дать контрпример.
check AcpCompactionRotation-no-atomic-store NoContextLoss -deadlock
check AcpCompactionRotation-no-bg-guard SingleCompactionPerSession -deadlock
check AcpCompactionRotation-early-erase-summary PendingSummaryDurableUntilDelivered -deadlock
check AcpCompactionRotation-intervening-wipes-summary PendingSummaryDurableUntilDelivered -deadlock
check AcpCompactionRotation-persist-bg-flag NoZombieBgInFlight -deadlock
check AcpCompactionRotation-no-epoch-sync RotationAfterCompactionOrThreshold -deadlock
check AcpCompactionRotation-no-threshold-rotation RotationAfterCompactionOrThreshold -deadlock
check AcpCompactionRotation-stale-lock PostRestartTurnCompletes -deadlock
check AcpCompactionRotation-prestep-keeps-pending CoreKeepsNewestCheckpoint -deadlock
check AcpCompactionRotation-limit-tools-last-step LimitTurnEndsWithText -deadlock
check AcpCompactionRotation-split-checkpoint-marker UnifiedCheckpointMarker -deadlock

# Обещание eve (лимит сессии с паузой и грантом) и режим iva-core (лимита нет).
check TurnLimitCompaction none -deadlock
check TurnLimitCompaction-hide-usage HiddenUsageIsRecorded -deadlock
check TurnLimitCompaction-lose-grant GrantSurvivesCancel -deadlock
check TurnLimitCompaction-iva-core none -deadlock
check TurnLimitCompaction-iva-core-hide-usage HiddenUsageIsRecorded -deadlock
check TurnLimitCompaction-iva-core-session-cap NeverParkedOnSessionLimit -deadlock

# Стенограмма пересказчика (вернули в T2383, D2 и D4): правка держит, мутанты — код до правки.
check CompactionTranscript none
check CompactionTranscript-cut-at-budget EveryOlderMessageSummarized
check CompactionTranscript-prior-in-transcript PriorCheckpointWhole
check CompactionTranscript-drop-annotations CheckpointAnnotations

# Сбой или «Стоп» пересказчика (вернули в T2386, D6): правка держит, мутанты — откат правки.
check CompactionFailure none
check CompactionFailure-allow-fallback SummarizerFailureKeepsHistory
check CompactionFailure-apply-on-cancel CancelDuringCompactionKeepsHistory
check CompactionFailure-retry-without-growth NoRetryWithoutGrowth

# Повтор на настоящем коде iva-core.
if ! command -v node >/dev/null 2>&1; then
  echo "FAIL replay: node not found (нужен Node 23.6+)"; failed=1
else
  out="$META/replay.out"
  if node limit-compaction-replay.ts >"$out" 2>&1; then
    for want in "HOLDS CoreKeepsNewestCheckpoint" "HOLDS LimitTurnEndsWithText" \
                "HOLDS PriorCheckpointWhole" "HOLDS EveryOlderMessageSummarized" \
                "HOLDS ShortConversationControl" "HOLDS UnifiedCheckpointMarker"; do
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
  fb_out="$META/fallback.out"
  if node ../docs/state-machines/findings/repro/compaction-fallback.ts >"$fb_out" 2>&1; then
    for want in "HOLDS SummarizerFailureKeepsHistory" "HOLDS CancelDuringCompactionKeepsHistory"; do
      id=${want#* }
      line=$(grep -E "^(FINDING|HOLDS) $id:" "$fb_out" | head -1)
      case "$line" in
        "$want:"*) echo "OK replay $line" ;;
        *) echo "FAIL replay $id: ${line:-no result}"; failed=1 ;;
      esac
    done
  else
    echo "FAIL compaction-fallback.ts: node exited with error"; cat "$fb_out"; failed=1
  fi
fi

[ "$failed" -eq 0 ] && echo "limit-compaction-check: all expectations met" || echo "limit-compaction-check: FAILED"
exit "$failed"
