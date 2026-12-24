#!/usr/bin/env bash
# Run the evals in this folder with `claude plugin eval`.
#
#   evals/run.sh                                   every case
#   evals/run.sh --case <name> --runs 5 --model <id>   any option of `claude plugin eval`
#
# They run on a temporary copy of the plugin in which the outside world is simulated, so nothing real is
# touched: the commands in stubs/ come first on PATH, and the files in overlay/ replace files of the copy.
# Needs Claude Code; every run is a real session and counts toward your usage.
set -euo pipefail
cd "$(dirname "$0")/.."
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
copy=$temp/$(basename "$PWD")
mkdir "$copy"
git ls-files -z | tar --null -T - -cf - | tar -xf - -C "$copy"

if [ -d evals/overlay ]; then
  cp -R "$copy" "$temp/src" # a simulated script hands --help to the real one in .src/
  mv "$temp/src" "$copy/.src"
  rm -rf "$copy/.src/evals" "$copy/evals/overlay"
  cp -R evals/overlay/. "$copy"
fi
if [ -d evals/stubs ]; then
  mkdir -p "$copy/.local"
  mv "$copy/evals/stubs" "$copy/.local/bin"
fi
status=0
EVAL_PLUGIN=$copy PATH=$copy/.local/bin:$PATH claude plugin eval "$copy" --trust-plugin --scaffold \
  --ablation none --no-publish --allow-tools Bash Write Edit "$@" || status=$?
mkdir -p evals/results
cp -R "$copy/evals/results/." evals/results/ 2>/dev/null && echo "Kept in evals/results/$(ls evals/results | tail -1)"
exit $status
