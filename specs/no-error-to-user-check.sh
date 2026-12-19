#!/bin/sh
# Закон «ни одна ошибка не доходит до пользователя» (W1896/W1897, W1899, W1900): модель и девять мутантов.
set -eu
cd "$(dirname "$0")"
. ./tlc-result.sh
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
META=$(mktemp -d)
trap 'rm -rf "$META"' EXIT
check() {
  config=$1
  expected=$2
  code=0
  "$TLC" -workers 1 -deadlock -metadir "$META/$config" -config "$config.cfg" NoErrorToUser.tla >"$META/$config.log" 2>&1 || code=$?
  tlc_expect "$META/$config.log" "$code" "$config.cfg" "$expected" || { cat "$META/$config.log"; exit 1; }
  echo "OK $config: $expected (exit $code)"
}
check NoErrorToUser none
check NoErrorToUser-fire-fallback NoErrorToUser
check NoErrorToUser-turn-failed-text NoErrorToUser
check NoErrorToUser-no-budget WakesBounded
check NoErrorToUser-drop-on-down NoSilentLoss
check NoErrorToUser-brief-fix-button NoErrorToUser
check NoErrorToUser-down-error-text NoErrorToUser
check NoErrorToUser-screen-error-text NoErrorToUser
check NoErrorToUser-block-in-every-turn NoErrorToUser
check NoErrorToUser-no-handed-mark NoDoubleWake
