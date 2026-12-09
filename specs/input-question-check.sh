#!/bin/sh
# InputQuestion.tla под TLC с проверкой ожиданий (R280-B T2339, скилл
# specs/skills/iva-verify-input-question/SKILL.md). Поиск в ширину, один поток — самый
# короткий контрпример. Ожидания:
#   InputQuestion-eve        обещание eve — без ошибок;
#   InputQuestion            код iva-core как есть — находка F1 (NoGuessWhenAsking);
#   InputQuestion-respond    respond() как в iva-core — находка F2 (AnswerNotLost);
#   InputQuestion-state      колбэк и deliver как в iva-core — находка F3 (AnswerNotLost);
#   InputQuestion-no-*       мутанты: каждый нарушает свой инвариант.
# Находка — строка FINDING; выход 0, пока каждая конфигурация даёт ровно ожидаемое. Любой сбой
# tlc или другое первое нарушение — ненулевой выход. LOG_DIR=<папка> сохраняет журналы TLC
# с контрпримерами (их читают скиллом /statechart).
set -u
cd "$(dirname "$0")" || exit 2
. ./tlc-result.sh || exit 2
TLC=${TLC:-$(command -v tlc || echo "$HOME/.local/bin/tlc")}
[ -x "$TLC" ] || { echo "input-question-check: tlc not found (set TLC=/path/to/tlc)"; exit 2; }
META=$(mktemp -d) || exit 2
trap 'rm -rf "$META"' EXIT
ok=0; failed=0
check() { # config expected [finding]; expected: none | <Invariant>
  cfg=$1; expect=$2; finding=${3:-}; log="$META/$cfg.log"
  cp InputQuestion.tla "$cfg.cfg" "$META/"
  (cd "$META" && "$TLC" -workers 1 -deadlock -metadir "$META/$cfg.states" -config "$cfg.cfg" InputQuestion.tla) >"$log" 2>&1
  code=$?
  if tlc_expect "$log" "$code" "$cfg.cfg" "$expect" ""; then
    if [ "$got" = none ]; then
      echo "OK $cfg: no error ($(sed -n 's/.* \([0-9,]*\) distinct states found.*/\1/p' "$log" | tail -1) distinct states)"
    elif [ -n "$finding" ]; then
      echo "FINDING $finding $cfg: $got violated on current iva-core (expected)"
    else
      echo "OK $cfg: $got violated (expected)"
    fi
    ok=$((ok+1))
  else
    echo "FAIL $cfg: got '${got:-error}', expected '$expect'"; failed=$((failed+1))
    sed -n '/^Error:/,$p' "$log" | head -40
  fi
}
check InputQuestion-eve none
check InputQuestion NoGuessWhenAsking F1
check InputQuestion-respond AnswerNotLost F2
check InputQuestion-state AnswerNotLost F3
check InputQuestion-no-remove AnswerOnce
check InputQuestion-no-settle NoLiveButtonsAfterAnswer
check InputQuestion-no-mirror ReplyIsAnswer
echo "input-question-check: $ok ok, $failed failed"
[ "$failed" -eq 0 ]
