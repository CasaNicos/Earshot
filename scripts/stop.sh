#!/usr/bin/env bash
# Stop the Earshot prototype server started by scripts/start.sh.
# Waits until the server has really gone, so start.sh can be run straight after.
cd "$(dirname "$0")/.." || exit 1
if [ ! -f data/server.pid ]; then
  echo "No pid file: Earshot does not seem to be running."
  exit 0
fi
PID="$(cat data/server.pid)"
if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
  kill "$PID"
  for _ in $(seq 1 50); do
    kill -0 "$PID" 2>/dev/null || break
    sleep 0.2
  done
  if kill -0 "$PID" 2>/dev/null; then
    echo "Earshot (pid $PID) has not stopped after 10 seconds. Not starting over it."
    exit 1
  fi
  echo "Stopped Earshot (pid $PID)."
else
  echo "Earshot was not running."
fi
: > data/server.pid
