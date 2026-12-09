#!/bin/sh
# Прежнее имя проверки AcpCompactionRotation. С T2340 модель проверяется вместе с
# TurnLimitCompaction и повтором на коде одной командой specs/limit-compaction-check.sh.
exec "$(dirname "$0")/limit-compaction-check.sh" "$@"
