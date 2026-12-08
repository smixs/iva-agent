#!/bin/sh
set -eu
cd "$(dirname "$0")"
. ./tlc-result.sh
mkdir -p ../.scratch/reminder-lifecycle
meta=$(mktemp -d "${TMPDIR:-../.scratch/reminder-lifecycle}/reminder-tlc.XXXXXX")
trap 'rm -rf "$meta"' EXIT
check() {
  config=$1; expected=$2
  code=0
  "${TLC:-$HOME/.local/bin/tlc}" -workers 1 -deadlock -metadir "$meta/$config" -config "$config.cfg" ReminderLifecycle.tla >"$meta/$config.log" 2>&1 || code=$?
  if [ -n "${REMINDER_TLC_LOG_DIR:-}" ]; then
    mkdir -p "$REMINDER_TLC_LOG_DIR"
    cp "$meta/$config.log" "$REMINDER_TLC_LOG_DIR/$config.log"
  fi
  tlc_expect "$meta/$config.log" "$code" "$config.cfg" "$expected" "" bfs || { cat "$meta/$config.log"; exit 1; }
  echo "$config: $expected (exit $code)"
  sed -n '/states generated/p; /distinct states/p; /No error has been found/p; /is violated/p; /Temporal properties were violated/p' "$meta/$config.log"
}
check ReminderLifecycle none
check ReminderLifecycle-routine none
check ReminderLifecycle-nopickup BoundedOutcome
check ReminderLifecycle-nopickup-live EveryFiringConcludes
check ReminderLifecycle-sysalert NoSystemAlert
check ReminderLifecycle-stale FactOfThisFiring
check ReminderLifecycle-recapture OncePerDue
check ReminderLifecycle-sweepopen DeliveredOrReason
check ReminderLifecycle-closelive NoFalseRetry
check ReminderLifecycle-blindcheck NoFalseRetry
check ReminderLifecycle-nofact RetryOnce
check ReminderLifecycle-forget AbandonedRetried
check ReminderLifecycle-sweepfirst RetryBeforeDrop
check ReminderLifecycle-takefirst RetryBeforeDrop
check ReminderLifecycle-retryblind NoFalseRetry

check ReminderLifecycle-text-ok none
check ReminderLifecycle-text TextRetainsDelivery
check ReminderLifecycle-resetdrop ResetRetainsDelivery
check ReminderLifecycle-textturn TextNeverRunsTurn
check ReminderLifecycle-minutetick NoMinuteDelay
