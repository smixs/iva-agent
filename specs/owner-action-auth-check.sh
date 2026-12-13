#!/bin/sh
# OwnerActionAuth.tla (ADR-0039): единый контракт подтверждённых внешних действий
# владельца across all 6 modes (chat, Reminder, Brief, Watch, Signal, Helper).
# Основная модель обязана проходить без ошибок; каждый мутант — падать ровно на
# своём целевом инварианте; witness — подтверждать достижимость фонового исполнения
# и сверки после сбоя без дубля.
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "owner-action-auth-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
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
  "$TLC" -workers 1 -deadlock -metadir "$META/$cfg.states" -config "$cfg.cfg" OwnerActionAuth.tla >"$log" 2>&1
  code=$?
  if tlc_expect "$log" "$code" "$cfg.cfg" "$expect" ""; then
    if [ "$got" = none ]; then
      echo "OK $cfg: no error"
    else
      echo "OK $cfg: $got violated (expected)"
    fi
  else
    echo "FAIL $cfg: exit $code, got '${got:-error}', expected '$expect'"
    cat "$log"
    failed=1
  fi
}

check OwnerActionAuth none
check OwnerActionAuth-mut-skip-auth ExecRequiresMatchingAuth
check OwnerActionAuth-mut-skip-target-action ExecRequiresMatchingAuth
check OwnerActionAuth-mut-skip-revoke RevokedNeverExecutes
check OwnerActionAuth-mut-skip-expiry ValidTermAndConditionRequired
check OwnerActionAuth-mut-skip-window ValidTermAndConditionRequired
check OwnerActionAuth-mut-escalation AuthorityOnlyFromOwnerChat
check OwnerActionAuth-mut-blind-retry NoDuplicateDelivery
check OwnerActionAuth-mut-conflate-autodelivery AutoDeliveryIndependent
check OwnerActionAuth-mut-mode-flat-ban ModeDoesNotCancelValidAuth
check OwnerActionAuth-witness-bg-reconcile NoBgExecAndReconcile
exit "$failed"
