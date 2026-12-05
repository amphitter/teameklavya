#!/bin/bash
# Start the production build, run one browser check against it, stop it again.
#
#   BROWSER_DEPS=/path/to/scratch ./run.sh stage-c.js
#   BROWSER_DEPS=/path/to/scratch THEME=dark ./run.sh axe-sweep.js
#
# The frontend must already be built (`npm run build`). BROWSER_DEPS is a
# directory whose node_modules/ holds playwright-core, @sparticuz/chromium and
# axe-core — see README.md. Nothing is installed into the frontend.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
FRONTEND="$(cd "$HERE/../.." && pwd)"
export PORT="${PORT:-3115}"
export BROWSER_DEPS="${BROWSER_DEPS:-$HERE}"
LOG="${TMPDIR:-/tmp}/next-start-$PORT.log"

cd "$FRONTEND" || exit 1
node node_modules/next/dist/bin/next start -p "$PORT" -H 127.0.0.1 > "$LOG" 2>&1 &
PID=$!
for _ in $(seq 1 80); do
  curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/" && break
  sleep 0.5
done

cd "$HERE" || exit 1
node "${1:-stage-c.js}"
STATUS=$?

kill "$PID" 2>/dev/null
# A stale next-server from an earlier run would answer on the same port.
if command -v ss > /dev/null 2>&1; then
  for pid in $(ss -ltnp 2>/dev/null | grep ":$PORT " | sed -n 's/.*pid=\([0-9]*\).*/\1/p'); do
    kill "$pid" 2>/dev/null
  done
fi
sleep 1
echo "check exit=$STATUS  still listening: $(ss -ltn 2>/dev/null | grep -c ":$PORT ")"
exit $STATUS
