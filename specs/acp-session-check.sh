#!/bin/sh
# AcpSessionLifecycle.tla under TLC: verifies per-session serialization, stale-resume
# fallback to session/new, and clean cancellation without orphaned turns over a persistent
# restartable `agy acp` child process (ADR-0034).
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "acp-session-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
if ! java -version >/dev/null 2>&1; then
  for jbin in /opt/homebrew/opt/openjdk/bin /opt/homebrew/opt/openjdk@25/bin /opt/homebrew/opt/openjdk@21/bin; do
    if [ -x "$jbin/java" ]; then PATH="$jbin:$PATH"; export PATH; break; fi
  done
fi
META=$(mktemp -d) || exit 2
trap 'rm -rf "$META"' EXIT
failed=0
check() { # config expected
  cfg=$1; expect=$2; log="$META/$cfg.log"
  "$TLC" -workers 1 -deadlock -metadir "$META/$cfg.states" -config "$cfg.cfg" AcpSessionLifecycle.tla >"$log" 2>&1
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
check AcpSessionLifecycle none
check AcpSessionLifecycle-no-lock SingleActiveTurn
check AcpSessionLifecycle-no-fallback NoStuckOnStaleResume
check AcpSessionLifecycle-no-cancel-cleanup NoOrphanAfterCancel
check AcpSessionLifecycle-dual-stdio SinglePluginOwner
exit "$failed"
