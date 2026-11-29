#!/bin/sh
# Model-checks StableCaptions.tla with TLC. Needs Java 11+.
#   docs/tla/check.sh                # every model in models/
#   docs/tla/check.sh Unfixed Power  # just these
# TLA2TOOLS can point at an existing tla2tools.jar; otherwise v1.8.0 is
# downloaded once to ~/.cache/tla2tools/ and its checksum verified.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
jar=${TLA2TOOLS:-"$HOME/.cache/tla2tools/tla2tools-1.8.0.jar"}
sha=df7cef5d37bcca879817424c001696e07fd094d68a72690449af3045fd972469

if [ ! -f "$jar" ]; then
  mkdir -p "$(dirname "$jar")"
  curl -fsSL -o "$jar.part" https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
  echo "$sha  $jar.part" | shasum -a 256 -c - >/dev/null
  mv "$jar.part" "$jar"
fi
# The runs below cd into this directory: a relative jar path must not move with them.
jar=$(cd "$(dirname "$jar")" && pwd)/$(basename "$jar")

[ $# -gt 0 ] || set -- Switching Power Navigation Liveness Unfixed

meta=$(mktemp -d)
trap 'rm -rf "$meta"' EXIT
status=0
for model in "$@"; do
  printf '%-11s ' "$model"
  log="$meta/$model.log"
  (cd "$here" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -deadlock \
    -noGenerateSpecTE -metadir "$meta/$model" -config "models/$model.cfg" StableCaptions.tla) >"$log" 2>&1 || true
  states=$(grep -oE '[0-9]+ distinct states found' "$log" | tail -1 || true)
  if grep -q 'No error has been found' "$log"; then
    result="ok"
  else
    result=$(grep -oE '(Invariant|Temporal properties?) [A-Za-z]* *(is|were) violated' "$log" | head -1 || true)
    [ -n "$result" ] || result="TLC failed"
  fi
  # Unfixed is the code before the fixes: it is expected to break SwitchHonored.
  expected="ok"; [ "$model" = Unfixed ] && expected="Invariant SwitchHonored is violated"
  if [ "$result" = "$expected" ]; then mark="as expected"; else mark="UNEXPECTED"; status=1; fi
  echo "$result ($states) - $mark"
  if [ "$result" = "TLC failed" ]; then
    tail -20 "$log" | sed 's/^/            | /'
  elif [ "$result" != ok ]; then
    grep -E '^State [0-9]+: <' "$log" | sed -E 's/ line [0-9].*//; s/^/            /'
  fi
done
exit $status
