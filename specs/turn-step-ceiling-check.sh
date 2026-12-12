#!/bin/sh
# TurnStepCeiling.tla под TLC: мягкий порог+coyote и страховка от зацикливания.
# Ждём: верная модель зелёная; каждый мутант ломает свой инвариант. ONLY=<cfg без .cfg> — один прогон.
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "turn-step-ceiling-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
META=$(mktemp -d) || exit 2
trap 'rm -rf "$META"' EXIT
failed=0
check() { # config expected
  cfg=$1; expect=$2; log="$META/$cfg.log"
  if [ -n "${ONLY:-}" ] && [ "$ONLY" != "$cfg" ]; then return; fi
  "$TLC" -workers 1 -deadlock -cleanup -metadir "$META/$cfg.states" -config "$cfg.cfg" TurnStepCeiling.tla >"$log" 2>&1
  code=$?
  if tlc_expect "$log" "$code" "$cfg.cfg" "$expect" ""; then
    if [ "$got" = none ]; then echo "OK $cfg: no error"; else echo "OK $cfg: $got violated (expected)"; fi
  else
    echo "FAIL $cfg: exit $code, got '${got:-error}', expected '$expect'"
    cat "$log"
    failed=1
  fi
}
check TurnStepCeiling none
check TurnStepCeiling-mut-ceiling-cut CeilingDoesNotCut
check TurnStepCeiling-mut-runaway-no-reason RunawayNamed
check TurnStepCeiling-mut-runaway-dangling NoDanglingToolCalls
exit "$failed"
