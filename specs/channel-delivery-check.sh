#!/bin/sh
# ChannelDelivery: what iva-core did with the Telegram channel handlers before T2382
# (ChannelDelivery.cfg, green), eve's promise (ChannelDelivery-eve.cfg, green), the findings on
# that code (red with the named rule, docs/state-machines/findings/delivery-auth-hooks.md), the
# broken variants of the rules it keeps (red), and the delivery chain returned in T2382
# (ChannelDelivery-queue.cfg, green; its mutant red). Exit 0 only when every config gives its verdict.
set -eu
cd "$(dirname "$0")"
. ./tlc-result.sh
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
CHECK_TMP=${TMPDIR:-../.scratch}
mkdir -p "$CHECK_TMP"
META=$(mktemp -d "$CHECK_TMP/channel-delivery.XXXXXX")
trap 'rm -rf "$META"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export JAVA_TOOL_OPTIONS=${JAVA_TOOL_OPTIONS:--Xmx2g}
failed=0
check() { # config expected: none | <Invariant>
  cfg=$1; expected=$2; code=0
  "$TLC" -workers 1 -metadir "$META/$cfg.states" \
    -config "$cfg.cfg" ChannelDelivery.tla >"$META/$cfg.log" 2>&1 || code=$?
  if tlc_expect "$META/$cfg.log" "$code" "$cfg.cfg" "$expected"; then
    echo "OK $cfg: $got (expected); exit=$code"
  else
    echo "FAIL $cfg: got '${got:-error}', expected '$expected'; exit=$code"
    cat "$META/$cfg.log"
    failed=$((failed + 1))
  fi
}
check ChannelDelivery none
check ChannelDelivery-eve none
check ChannelDelivery-helper-mark HelperMarkedAfterReply
check ChannelDelivery-live-claim LiveTurnClaimed
check ChannelDelivery-live-draft DraftOfLiveTurn
check ChannelDelivery-left-running NothingLeftRunning
check ChannelDelivery-reply-before-idle ReplyBeforeIdle
check ChannelDelivery-end-by-session EndClearsOwnTurnOnly
check ChannelDelivery-mark-without-reply MarkOnlyAfterReply
check ChannelDelivery-retold OutcomeNotRetold
check ChannelDelivery-queue none
check ChannelDelivery-queue-no-wait OutcomeNotRetold
[ "$failed" -eq 0 ]
