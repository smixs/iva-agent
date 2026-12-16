#!/bin/sh
# BrokerGrant: the Tool Broker grant of a turn in post-T3520 iva-core (BrokerGrant.cfg and
# BrokerGrant-short.cfg, green with LiveCallServed and TodoKept included) plus broken mutants
# (red with the named invariant). Exit 0 only when every config gives its verdict.
set -eu
cd "$(dirname "$0")"
. ./tlc-result.sh
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
if ! java -version >/dev/null 2>&1; then
  for jbin in /opt/homebrew/opt/openjdk/bin /opt/homebrew/opt/openjdk@25/bin /opt/homebrew/opt/openjdk@21/bin; do
    if [ -x "$jbin/java" ]; then PATH="$jbin:$PATH"; export PATH; break; fi
  done
fi
CHECK_TMP=${TMPDIR:-../.scratch}
mkdir -p "$CHECK_TMP"
META=$(mktemp -d "$CHECK_TMP/broker-grant.XXXXXX")
trap 'rm -rf "$META"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export JAVA_TOOL_OPTIONS=${JAVA_TOOL_OPTIONS:--Xmx2g}
failed=0
check() { # config expected: none | <Invariant>
  cfg=$1; expected=$2; code=0
  "$TLC" -workers 1 -metadir "$META/$cfg.states" \
    -config "$cfg.cfg" BrokerGrant.tla >"$META/$cfg.log" 2>&1 || code=$?
  if tlc_expect "$META/$cfg.log" "$code" "$cfg.cfg" "$expected"; then
    echo "OK $cfg: $got (expected); exit=$code"
  else
    echo "FAIL $cfg: got '${got:-error}', expected '$expected'; exit=$code"
    cat "$META/$cfg.log"
    failed=$((failed + 1))
  fi
}
check BrokerGrant none
check BrokerGrant-short none
check BrokerGrant-live-ttl LiveCallServed
check BrokerGrant-todo TodoKept
check BrokerGrant-no-revoke TokenDiesWithTurn
check BrokerGrant-no-abort-check NoToolAfterEnd
check BrokerGrant-eager-overflow SchemasWithinBudget
[ "$failed" -eq 0 ]
