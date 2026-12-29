#!/usr/bin/env bash
# Keeps the campaign queue and delivery events moving: asks the app for one run at a time, in a loop.
# The app does the work, so this needs no database or AWS access of its own.
set -u
: "${WORKER_SECRET:?WORKER_SECRET is not set}"
last_error=""
while true; do
  # The secret goes in on stdin so it does not show in the process list.
  reply=$(printf 'header = "Authorization: Bearer %s"\n' "$WORKER_SECRET" | curl -sS --max-time 300 -K - -X POST http://127.0.0.1:3000/api/internal/worker 2>&1)
  case "$reply" in
    *'"errors":[]'*) last_error="" ;;
    *) [ "$reply" = "$last_error" ] || printf 'worker: %.500s\n' "$reply"; last_error=$reply ;;
  esac
  case "$reply" in *'"more":true,"errors":[]'*) sleep 1 ;; *) sleep 10 ;; esac
done
