#!/bin/sh
# OwnerActionJournal.tla (T3206): переход журнала ключей 0.5.17. Эталон без ошибок;
# каждый мутант падает на инварианте дубля или потерянной новой операции.
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "owner-action-journal-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
if ! java -version >/dev/null 2>&1; then
  for jbin in /opt/homebrew/opt/openjdk/bin /opt/homebrew/opt/openjdk@25/bin /opt/homebrew/opt/openjdk@21/bin; do
    if [ -x "$jbin/java" ]; then PATH="$jbin:$PATH"; export PATH; break; fi
  done
fi
META=$(mktemp -d "${TMPDIR:-/tmp}/owner-action-journal-tlc.XXXXXX") || exit 2
trap 'rm -rf "$META"' EXIT
failed=0
check() {
  cfg=$1; expect=$2; log="$META/$cfg.log"
  "$TLC" -workers 1 -deadlock -metadir "$META/$cfg.states" -config "$cfg.cfg" OwnerActionJournal.tla >"$log" 2>&1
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

check OwnerActionJournal none
check OwnerActionJournal-mut-chat-swallows-helper DifferentOperationWritten
check OwnerActionJournal-mut-same-helper-duplicate NoDuplicateEntry
check OwnerActionJournal-mut-date-sticky DifferentOperationWritten
check OwnerActionJournal-mut-overnight-sticky DifferentOperationWritten
exit "$failed"
