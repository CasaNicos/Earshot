#!/usr/bin/env bash
# Start the Earshot prototype server in the background.
# Log: data/server.log    Stop it again with: scripts/stop.sh
cd "$(dirname "$0")/.." || exit 1
mkdir -p data
if [ -f data/server.pid ] && kill -0 "$(cat data/server.pid)" 2>/dev/null; then
  echo "Earshot is already running (pid $(cat data/server.pid))."
  exit 0
fi
nohup node server/server.js >> data/server.log 2>&1 &
echo $! > data/server.pid
sleep 1.5
tail -n 7 data/server.log
