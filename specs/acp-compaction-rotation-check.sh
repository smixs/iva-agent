#!/bin/sh
# AcpCompactionRotation.tla under TLC: verifies auto-compaction, durable ACP session
# rotation (data/acp-sessions.json), and crash/restart recovery — deadlock freedom,
# single compaction per session, no context loss, durable pendingCheckpointSummary,
# and post-restart turn liveness.
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "acp-compaction-rotation-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
if ! java -version >/dev/null 2>&1; then
  for jbin in /opt/homebrew/opt/openjdk/bin /opt/homebrew/opt/openjdk@25/bin /opt/homebrew/opt/openjdk@21/bin; do
    if [ -x "$jbin/java" ]; then PATH="$jbin:$PATH"; export PATH; break; fi
  done
fi
WORKERS=${TLC_WORKERS:-2}
META=$(mktemp -d) || exit 2
trap 'rm -rf "$META"' EXIT
failed=0

check() { # config expected deadlock_flag
  cfg=$1; expect=$2; dlflag=${3:-}
  log="$META/$cfg.log"
  if [ -n "$dlflag" ]; then
    "$TLC" -workers "$WORKERS" "$dlflag" -metadir "$META/$cfg.states" -config "$cfg.cfg" AcpCompactionRotation.tla >"$log" 2>&1
  else
    "$TLC" -workers "$WORKERS" -metadir "$META/$cfg.states" -config "$cfg.cfg" AcpCompactionRotation.tla >"$log" 2>&1
  fi
  code=$?
  if tlc_expect "$log" "$code" "$cfg.cfg" "$expect" ""; then
    if [ "$got" = none ]; then
      gen=$(sed -n 's/^\([0-9,]*\) states generated.*/\1/p' "$log" | tail -1)
      dist=$(sed -n 's/.* \([0-9,]*\) distinct states found.*/\1/p' "$log" | tail -1)
      echo "OK $cfg: no error (${gen:-?} states generated, ${dist:-?} distinct states, deadlock check ON)"
    else
      echo "OK $cfg: $got violated (expected, exit $code)"
    fi
  else
    echo "FAIL $cfg: exit $code, got '${got:-error}', expected '$expect'"
    cat "$log"
    failed=1
  fi
}

# Main passing model (deadlock check ON + all safety invariants + liveness properties)
check AcpCompactionRotation none

# Mutants (each breaks one guard and must produce a counterexample)
check AcpCompactionRotation-no-atomic-store NoContextLoss -deadlock
check AcpCompactionRotation-no-bg-guard SingleCompactionPerSession -deadlock
check AcpCompactionRotation-early-erase-summary PendingSummaryDurableUntilDelivered -deadlock
check AcpCompactionRotation-intervening-wipes-summary PendingSummaryDurableUntilDelivered -deadlock
check AcpCompactionRotation-persist-bg-flag NoZombieBgInFlight -deadlock
check AcpCompactionRotation-no-epoch-sync RotationAfterCompactionOrThreshold -deadlock
check AcpCompactionRotation-no-threshold-rotation RotationAfterCompactionOrThreshold -deadlock
check AcpCompactionRotation-stale-lock PostRestartTurnCompletes -deadlock

exit "$failed"
