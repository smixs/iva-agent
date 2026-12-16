#!/bin/sh
# ScheduleHost.tla под TLC: хозяин расписаний (eve/Nitro против iva-core croner) под тиком
# proactive и секундным тиком напоминаний. Каждый конфиг — с ожиданием: none — без ошибок,
# имя инварианта — TLC обязан нарушить именно его. Находки на текущем коде (S1, S2 в
# docs/state-machines/findings/schedules.md) ожидаются красными и печатаются как FINDING.
# Любое несовпадение ожидания — ненулевой выход. Прогон — секунды; тяжёлых конфигов нет.
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "schedule-host-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
if ! java -version >/dev/null 2>&1; then
  for jbin in /opt/homebrew/opt/openjdk/bin /opt/homebrew/opt/openjdk@25/bin /opt/homebrew/opt/openjdk@21/bin; do
    if [ -x "$jbin/java" ]; then PATH="$jbin:$PATH"; export PATH; break; fi
  done
fi
# Коммит сверки и охват — как в specs/skills/iva-verify-schedules/SKILL.md. Изменение файла
# охвата после SYNC (включая незакоммиченное) печатается DRIFT: модель надо перечитать с кодом.
SYNC=75548b70
COVERED="packages/iva-core/src/server.ts packages/iva-core/src/schedules.ts packages/iva-core/src/definitions.ts
agent/schedules/proactive.ts agent/schedules/reminders.ts agent/schedules/jobs-watchdog.ts agent/schedules/memory-night.ts
agent/lib/schedule-runner.ts agent/lib/job-state.ts agent/lib/job-facts.ts agent/lib/schedule-table.ts agent/lib/fs-atomic.ts
agent/lib/reminder-tick.ts agent/lib/reminder-store.ts agent/lib/run-status.ts
scripts/proactive/tick.ts scripts/reminders/fire.ts"
if git -C .. rev-parse -q --verify "$SYNC^{commit}" >/dev/null 2>&1; then
  # shellcheck disable=SC2086
  drift=$(git -C .. diff --name-only "$SYNC" -- $COVERED)
  if [ -n "$drift" ]; then
    echo "DRIFT since $SYNC — covered code changed, re-read the model against it:"
    printf '%s\n' "$drift" | sed 's/^/  /'
  fi
fi
META=$(mktemp -d) || exit 2
trap 'rm -rf "$META"' EXIT
ok=0; failed=0
check() { # config expected kind: green | finding | broken | change
  cfg=$1; expect=$2; kind=$3; log="$META/$cfg.log"
  "$TLC" -workers 1 -deadlock -metadir "$META/$cfg" -config "$cfg.cfg" ScheduleHost.tla >"$log" 2>&1
  code=$?
  if tlc_expect "$log" "$code" "$cfg.cfg" "$expect" ""; then
    ok=$((ok+1))
    case "$kind" in
      green)   dist=$(sed -n 's/.* \([0-9,]*\) distinct states found.*/\1/p' "$log" | tail -1)
               echo "OK $cfg: no error (${dist:-?} distinct states)";;
      finding) echo "FINDING $cfg: $got violated on current code (expected, see findings/schedules.md)";;
      change)  echo "CHANGE $cfg: $got violated — eve promise iva-core dropped (ENGINE.md, input 16)";;
      broken)  echo "OK $cfg: $got violated on the broken variant (expected)";;
    esac
  else
    echo "FAIL $cfg: exit $code, got '${got:-error}', expected '$expect'"
    cat "$log"
    failed=$((failed+1))
  fi
}
# Что iva-core держит сам.
check ScheduleHost none green
check ScheduleHost-tick none green
# Обещание eve: модель eve держит всё.
check ScheduleHost-eve none green
check ScheduleHost-eve-tick none green
# Обещание eve, которого в iva-core нет, и его следствия (находки).
check ScheduleHost-core-inflight OneRunInFlight change
check ScheduleHost-core-tick-inflight OneTickInFlight change
check ScheduleHost-core-falseclose FailureClosedByWork finding
check ScheduleHost-core-twochildren OneChildPerFiring finding
check ScheduleHost-core-twotexts OneTextPerFiring finding
# Сломанные варианты: каждый инвариант обязан падать.
check ScheduleHost-nolock OneWorker broken
check ScheduleHost-splitclaim ClaimOnce broken
check ScheduleHost-eve-nocoalesce OneRunInFlight broken
check ScheduleHost-eve-nowait FailureClosedByWork broken
check ScheduleHost-eve-tick-nowait OneTickInFlight broken
check ScheduleHost-eve-tick-nocoalesce OneChildPerFiring broken
check ScheduleHost-eve-tick-nowait-text OneTextPerFiring broken
echo "schedule-host-check: $ok ok, $failed failed"
[ "$failed" -eq 0 ]
