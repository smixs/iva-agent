#!/bin/sh
# OutboundText.tla: плагин идёт до outbound-Gate, сбой откатывает отправку к исходному
# тексту. Мутанты порядка и доставки обязаны ломать свои инварианты.
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "outbound-text-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
if ! java -version >/dev/null 2>&1; then
  for jbin in /opt/homebrew/opt/openjdk/bin /opt/homebrew/opt/openjdk@25/bin /opt/homebrew/opt/openjdk@21/bin; do
    if [ -x "$jbin/java" ]; then PATH="$jbin:$PATH"; export PATH; break; fi
  done
fi
META=$(mktemp -d) || exit 2
trap 'rm -rf "$META"' EXIT
failed=0
check() {
  cfg=$1; expect=$2; log="$META/$cfg.log"
  "$TLC" -workers 1 -deadlock -metadir "$META/$cfg.states" -config "$cfg.cfg" OutboundText.tla >"$log" 2>&1
  code=$?
  if tlc_expect "$log" "$code" "$cfg.cfg" "$expect" ""; then
    if [ "$got" = none ]; then echo "OK $cfg: no error (rc=$code)"; else echo "OK $cfg: $got violated (expected, rc=$code)"; fi
  else
    echo "FAIL $cfg: exit $code, got '${got:-error}', expected '$expect'"
    cat "$log"
    failed=1
  fi
}
check OutboundText none
check OutboundText-rollback-loses FailureRollback
check OutboundText-gate-before-plugin GateAfterPlugin
check OutboundText-blind-retry NoDuplicate
check OutboundText-silent-unknown NoSilentLoss
check OutboundText-silent-refusal NoSilentLoss
exit "$failed"
