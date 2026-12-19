#!/bin/sh
# TelegramMedia: bounded Telegram media download retries inside the poller's direct
# acceptance window (issue #421). Green on single-file and 2-part batch configs; red on
# each defect mutant (legacy 300s timeout, unbounded getFile, unshared batch budget,
# no retry on transient stall, silent media loss, a failure sent to the owner instead of the
# model, retrying permanent errors).
set -eu
cd "$(dirname "$0")"
. ./tlc-result.sh
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
CHECK_TMP=${TMPDIR:-../.scratch}
mkdir -p "$CHECK_TMP"
META=$(mktemp -d "$CHECK_TMP/telegram-media.XXXXXX")
trap 'rm -rf "$META"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export JAVA_TOOL_OPTIONS=${JAVA_TOOL_OPTIONS:--Xmx2g}
failed=0
check() { # config expected: none | <Invariant>
  cfg=$1; expected=$2; code=0
  "$TLC" -workers 1 -metadir "$META/$cfg.states" \
    -config "$cfg.cfg" TelegramMedia.tla >"$META/$cfg.log" 2>&1 || code=$?
  if tlc_expect "$META/$cfg.log" "$code" "$cfg.cfg" "$expected"; then
    echo "OK $cfg: $got (expected); exit=$code"
  else
    echo "FAIL $cfg: got '${got:-error}', expected '$expected'; exit=$code"
    cat "$META/$cfg.log"
    failed=$((failed + 1))
  fi
}
check TelegramMedia none
check TelegramMedia-batch none
check TelegramMedia-legacy-300s DownloadFitsAcceptanceWindow
check TelegramMedia-unbounded-getfile DownloadFitsAcceptanceWindow
check TelegramMedia-no-batch-budget DownloadFitsAcceptanceWindow
check TelegramMedia-no-retry-transient SingleTransientBlinkCannotExhaust
check TelegramMedia-silent-failure NoSilentMediaLoss
check TelegramMedia-owner-notice ErrorReachesModel
check TelegramMedia-retry-permanent NoRetryOnPermanentError
[ "$failed" -eq 0 ]
