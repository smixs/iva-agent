#!/bin/sh
# BackgroundTurnResult.tla: у фонового хода один итог ядра — text, iva:none или
# провал с причиной. before и мутанты обязаны ломать свои инварианты.
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "background-turn-result-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
META=$(mktemp -d) || exit 2
trap 'rm -rf "$META"' EXIT
failed=0
check() {
  cfg=$1; expect=$2; log="$META/$cfg.log"
  if [ -n "${ONLY:-}" ] && [ "$ONLY" != "$cfg" ]; then return; fi
  "$TLC" -workers 1 -deadlock -metadir "$META/$cfg.states" -config "$cfg.cfg" BackgroundTurnResult.tla >"$log" 2>&1
  code=$?
  if tlc_expect "$log" "$code" "$cfg.cfg" "$expect" ""; then
    if [ "$got" = none ]; then echo "OK $cfg: no error"; else echo "OK $cfg: $got violated (expected)"; fi
  else
    echo "FAIL $cfg: exit $code, got '${got:-error}', expected '$expect'"
    cat "$log"
    failed=1
  fi
}
check BackgroundTurnResult none
check BackgroundTurnResult-before ReadMatchesTruth
check BackgroundTurnResult-mut-drop-outcome ReadMatchesTruth
check BackgroundTurnResult-mut-drop-reason FailureNamed
exit "$failed"
