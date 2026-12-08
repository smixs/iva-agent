#!/bin/sh
# All TLA+ checks of the delivery-auth-hooks subsystem (skill specs/skills/iva-verify-delivery-auth-hooks).
# Exit 0 only when every model gives every expected verdict.
set -u
cd "$(dirname "$0")"
rc=0
for c in channel-delivery-check.sh broker-grant-check.sh hook-order-check.sh; do
  echo "== $c"
  sh "./$c" || rc=1
done
[ "$rc" -eq 0 ] && echo "delivery-auth-hooks: all verdicts as expected" || echo "delivery-auth-hooks: MISMATCH"
exit "$rc"
