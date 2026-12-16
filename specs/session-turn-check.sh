#!/bin/sh
# SessionTurn.tla под TLC: жизнь сессии и хода iva-core и договор потока событий с Ивой
# (скилл specs/skills/iva-verify-session-turn/SKILL.md). Ждём: код iva-core и поведение eve
# зелёные; каждый мутант ломает свой инвариант; каждая находка — красная на текущем коде.
# Код выхода 0 — все ожидания совпали. ONLY=<имя cfg без .cfg> гоняет один конфиг.
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "session-turn-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
WORKERS=${WORKERS:-4}
META=$(mktemp -d) || exit 2
trap 'rm -rf "$META"' EXIT
failed=0
check() { # config expected
  cfg=$1; expect=$2; log="$META/$cfg.log"
  if [ -n "${ONLY:-}" ] && [ "$ONLY" != "$cfg" ]; then return; fi
  # Находки — в один поток: BFS TLC даёт кратчайший контрпример только с одним потоком.
  case "$cfg" in *-find-*) w=1 ;; *) w=$WORKERS ;; esac
  "$TLC" -workers "$w" -deadlock -metadir "$META/$cfg.states" -config "$cfg.cfg" SessionTurn.tla >"$log" 2>&1
  code=$?
  if tlc_expect "$log" "$code" "$cfg.cfg" "$expect" ""; then
    if [ "$got" = none ]; then
      echo "OK $cfg: no error ($(sed -n 's/.* \([0-9,]*\) distinct states found.*/\1/p' "$log" | tail -1) distinct states)"
    else
      echo "OK $cfg: $got violated (expected)"
    fi
  else
    echo "FAIL $cfg: exit $code, got '${got:-error}', expected '$expect'"
    cat "$log"
    failed=1
  fi
}
# Код iva-core и поведение eve.
check SessionTurn none
check SessionTurn-eve none
# Мутанты: держащий инвариант ловит поломку кода.
check SessionTurn-mut-no-queue OneTurnAtATime
check SessionTurn-mut-cancel-no-boundary BoundaryEndsEveryTurn
check SessionTurn-mut-close-on-turn-event StreamEndsAtOwnBoundary
check SessionTurn-mut-no-replay-close NoHangAfterBoundary
check SessionTurn-mut-no-cold-idle RunningHasActiveTurn
check SessionTurn-mut-no-turn-id-check StaleCancelSparesCurrent
check SessionTurn-mut-no-abort-check AbortedEndsCancelled
check SessionTurn-mut-recoverable-fails RecoverableFailureWaits
check SessionTurn-mut-runaway-dangling NoDanglingToolCalls
check SessionTurn-mut-runaway-no-reason RunawayNamed
# Вернули в T2439 (I-78, F12/I-08): откат правки — код до неё.
check SessionTurn-mut-reset-race QueuedTurnEndsVisibly
check SessionTurn-mut-save-after-reset NoFileAfterReset
# Вернули правкой F11: бросок в подготовке хода ловится try хода и закрывается границей session.*.
check SessionTurn-mut-start-throws BoundaryEndsEveryTurn
check SessionTurn-mut-start-throws-hang NoHangAfterBoundary
check SessionTurn-mut-start-throws-stream StreamEndsAtOwnBoundary
# Находки: обещание eve нарушено на текущем коде (docs/state-machines/findings/session-turn.md).
check SessionTurn-find-F1-step-failed StepFailedFirst
check SessionTurn-find-F3-failed-final FailedSessionIsFinal
check SessionTurn-find-F6-session-started SessionStartedFirst
check SessionTurn-find-F7-message-received MessageReceivedAfterStart
check SessionTurn-find-F8-turn-id TurnIdIsSequence
check SessionTurn-find-F9-stream-replay StreamOnlyItsTurn
check SessionTurn-find-F10-cancel-answer CancelAnswerUnderstood
exit "$failed"
