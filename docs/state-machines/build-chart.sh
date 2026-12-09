#!/bin/sh
# Собирает картинку сценария скиллом statechart и рисует её Pele.
#   sh docs/state-machines/build-chart.sh <папка> [--write]
# <папка>: message-reply, reminder-path, question-buttons, compact, helper-result.
# Без --write: собирает во временную папку и сверяет chart.mmd и chart.svg с лежащими в
# docs/state-machines/<папка>/chart/; код 0 - картинка та же. С --write - кладёт новые.
# Нужны: скилл ~/.agents/skills/statechart, TLC (TLA2TOOLS, JAVA) и Pele 1.9.0 (PELE_DIR).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
name=${1:?usage: build-chart.sh <folder> [--write]}
mode=${2:-check}
dir="$here/$name"
[ -d "$dir" ] || { echo "нет папки $dir" >&2; exit 2; }
spec=$(ls "$dir"/*.tla | head -n 1)
cfg="${spec%.tla}.cfg"
: "${TLA2TOOLS:=$HOME/.local/share/tla/tla2tools.jar}"
if [ -z "${JAVA:-}" ]; then
  JAVA=java
  [ -x /opt/homebrew/opt/openjdk/bin/java ] && JAVA=/opt/homebrew/opt/openjdk/bin/java
fi
export TLA2TOOLS JAVA
statechart=${STATECHART:-$HOME/.agents/skills/statechart/scripts/statechart}
out=$(mktemp -d "${TMPDIR:-/tmp}/statechart-$name.XXXXXX")
trap 'rm -rf "$out"' EXIT
# Код 1 у statechart значит «правило ломается» - так и задумано: красное на картинке -
# место, где ядро ломает сценарий. Код 2 и выше - сбой.
set +e
"$statechart" "$spec" --config "$cfg" --view "$dir/view.ts" --out "$out/chart" >"$out/log" 2>&1
code=$?
set -e
if [ "$code" -gt 1 ] || [ ! -f "$out/chart/chart.mmd" ]; then
  cat "$out/log" >&2
  exit 2
fi
node "$here/render-chart.mjs" "$out/chart/chart.mmd" "$out/chart/chart.svg"
if [ "$mode" = "--write" ]; then
  mkdir -p "$dir/chart"
  cp "$out/chart/chart.mmd" "$out/chart/chart.svg" "$out/chart/report.md" "$dir/chart/"
  echo "записано: $dir/chart (statechart код $code)"
  exit 0
fi
cmp -s "$out/chart/chart.mmd" "$dir/chart/chart.mmd" && cmp -s "$out/chart/chart.svg" "$dir/chart/chart.svg" || {
  diff "$dir/chart/chart.mmd" "$out/chart/chart.mmd" >&2 || true
  echo "РАЗНИЦА: $name - картинка не совпала с docs/state-machines/$name/chart" >&2
  exit 1
}
echo "та же картинка: $name (chart.mmd и chart.svg совпали, statechart код $code)"
