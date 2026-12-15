#!/bin/sh
set -eu
cd "$(dirname "$0")"
. ./tlc-result.sh
meta=$(mktemp -d)
trap 'rm -rf "$meta"' EXIT
check() {
  code=0
  "${TLC:-tlc}" -workers 1 -metadir "$meta/$1" -config "$1.cfg" BackgroundReply.tla >"$meta/$1.log" 2>&1 || code=$?
  if ! tlc_expect "$meta/$1.log" "$code" "$1.cfg" "$2"; then
    cat "$meta/$1.log" >&2
    exit 1
  fi
  echo "OK $1: exit $code, error $got"
}
check BackgroundReply none
check BackgroundReply-before ReplyHasTurn
check BackgroundReply-volatile ReplyHasTurn
