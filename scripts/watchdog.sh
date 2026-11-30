#!/bin/bash
# =============================================================================
# watchdog.sh -- heal the app when the cPanel host leaves it hung, and say so.
#
# Run from cPanel cron every 5 minutes:
#   */5 * * * * bash /home/jlazxdoi/api/scripts/watchdog.sh >/dev/null 2>&1
#
# 1. Checks https://<domain>/api/health (200 and "ok":true).
# 2. After FAIL_LIMIT failures in a row, kills the app instance and asks
#    Passenger to start a fresh one (same recovery as deploy-artifact.ps1).
# 3. Re-pins the Passenger pool in public_html/.htaccess if cPanel dropped it.
# 4. Emails an alert through the Resend API when it restarts the app, while the
#    app stays down (at most hourly), and when it recovers.
#
# Deliberately light (bash, curl, grep): it must still run when the account is
# near its process limit. Skips while a deploy holds tmp/deploy.lock.
#
# Env (read from $APP/.env.production; only these keys are read):
#   RESEND_API_KEY, SUPPORT_FROM_EMAIL (sender), WATCHDOG_ALERT_TO or
#   CONTACT_TO_EMAIL (recipient).
# Set WATCHDOG_DRY_RUN=1 to log what would happen without killing or emailing.
# WATCHDOG_URL overrides the health URL (for testing).
# =============================================================================
set -u

APP="${WATCHDOG_APP:-/home/jlazxdoi/api}"
DOMAIN="${WATCHDOG_DOMAIN:-mymailmarket.com}"
URL="${WATCHDOG_URL:-https://$DOMAIN/api/health}"
HTACCESS="${WATCHDOG_HTACCESS:-/home/jlazxdoi/public_html/.htaccess}"
FAIL_LIMIT="${WATCHDOG_FAIL_LIMIT:-2}"
DRY="${WATCHDOG_DRY_RUN:-0}"
STATE_DIR="$APP/tmp"
STATE="$STATE_DIR/watchdog.state"
LOCK="$STATE_DIR/deploy.lock"
LOG_DIR="$APP/logs"
LOG="$LOG_DIR/watchdog.log"
ENV_FILE="$APP/.env.production"

mkdir -p "$STATE_DIR" "$LOG_DIR"
now=$(date -u +%s)

log() {
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >> "$LOG"
  # Keep the log small.
  if [ "$(wc -l < "$LOG")" -gt 1200 ]; then
    tail -n 1000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
  fi
}

# Reads one key from the env file without sourcing it (values may not be shell-safe).
env_value() {
  [ -f "$ENV_FILE" ] || return 0
  grep -m1 "^$1=" "$ENV_FILE" | cut -d= -f2- | tr -d '\r' | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# State: fails=<n> down_since=<epoch> last_alert=<epoch> last_digest=<epoch>
fails=0; down_since=0; last_alert=0; last_digest=0
if [ -f "$STATE" ]; then
  fails=$(sed -n 's/^fails=//p' "$STATE"); down_since=$(sed -n 's/^down_since=//p' "$STATE")
  last_alert=$(sed -n 's/^last_alert=//p' "$STATE"); last_digest=$(sed -n 's/^last_digest=//p' "$STATE")
  fails=${fails:-0}; down_since=${down_since:-0}; last_alert=${last_alert:-0}; last_digest=${last_digest:-0}
fi
save_state() { printf 'fails=%s\ndown_since=%s\nlast_alert=%s\nlast_digest=%s\n' "$fails" "$down_since" "$last_alert" "$last_digest" > "$STATE"; }

# Once a day: if the app recorded server errors (app_errors) in the last 24 h, email the count.
daily_digest() {
  [ $(( now - last_digest )) -ge 86400 ] || return 0
  last_digest=$now
  local base key since range count
  base=$(env_value NEXT_PUBLIC_SUPABASE_URL); key=$(env_value SUPABASE_SERVICE_ROLE_KEY)
  [ -n "$base" ] && [ -n "$key" ] || { log "digest skipped (Supabase env missing)"; return 0; }
  since=$(date -u -d '-1 day' +%Y-%m-%dT%H:%M:%SZ)
  range=$(curl -s -o /dev/null -D - --max-time 20 "$base/rest/v1/app_errors?select=id&created_at=gte.$since&limit=1" \
    -H "apikey: $key" -H "Authorization: Bearer $key" -H 'Prefer: count=exact' | tr -d '\r' | sed -n 's/^[Cc]ontent-[Rr]ange: .*\/\([0-9]*\)$/\1/p')
  count=${range:-}
  if [ -z "$count" ]; then log "digest: could not read app_errors"; return 0; fi
  log "digest: $count server errors in 24 h"
  [ "$count" -gt 0 ] && send_alert "mymailmarket.com: $count server errors in the last 24 hours" "See Administration, Server errors, at https://$DOMAIN/admin/subscriptions for the details."
  return 0
}

send_alert() {
  local subject="$1" body="$2"
  local key from to
  key=$(env_value RESEND_API_KEY); from=$(env_value SUPPORT_FROM_EMAIL)
  to=$(env_value WATCHDOG_ALERT_TO); [ -n "$to" ] || to=$(env_value CONTACT_TO_EMAIL)
  if [ -z "$key" ] || [ -z "$from" ] || [ -z "$to" ]; then log "alert skipped (RESEND_API_KEY, SUPPORT_FROM_EMAIL or recipient missing): $subject"; return; fi
  if [ "$DRY" = "1" ]; then log "dry-run: would email $to: $subject"; return; fi
  # Subjects and bodies are fixed text built here, with no quotes or backslashes.
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 https://api.resend.com/emails \
    -H "Authorization: Bearer $key" -H 'Content-Type: application/json' \
    -d "{\"from\":\"MYMAILMARKET watchdog <$from>\",\"to\":[\"$to\"],\"subject\":\"$subject\",\"text\":\"$body\"}")
  log "alert sent ($code): $subject"
}

healthy() {
  local body
  body=$(curl -s --max-time 20 -w '\n%{http_code}' "$URL" 2>/dev/null) || return 1
  [ "$(printf '%s' "$body" | tail -n 1)" = "200" ] && printf '%s' "$body" | grep -q '"ok":true'
}

# Re-pin the Passenger pool if cPanel rewrote .htaccess (see pin-app-pool.sh).
if [ -f "$HTACCESS" ] && ! grep -q '^PassengerMaxPoolSize' "$HTACCESS" && [ -f "$APP/scripts/pin-app-pool.sh" ]; then
  if [ "$DRY" = "1" ]; then log "dry-run: would re-pin the Passenger pool"; else bash "$APP/scripts/pin-app-pool.sh" "$APP" >> "$LOG" 2>&1 && log "re-pinned the Passenger pool in .htaccess"; fi
fi

# A deploy restarts the app itself; don't fight it. A lock older than 45 min is a deploy that died.
if [ -f "$LOCK" ]; then
  age=$(( now - $(stat -c %Y "$LOCK" 2>/dev/null || echo "$now") ))
  if [ "$age" -lt 2700 ]; then log "deploy in progress; skipped"; exit 0; fi
  log "stale deploy lock (${age}s); removing"; rm -f "$LOCK"
fi

if healthy; then
  if [ "$down_since" != "0" ]; then
    minutes=$(( (now - down_since) / 60 ))
    log "recovered after about ${minutes} min"
    send_alert "mymailmarket.com is back up" "The site answered its health check again after about ${minutes} minutes down."
  fi
  fails=0; down_since=0; last_alert=0
  daily_digest
  save_state
  exit 0
fi

fails=$(( fails + 1 ))
[ "$down_since" = "0" ] && down_since=$now
log "health check failed ($fails in a row)"
if [ "$fails" -lt "$FAIL_LIMIT" ]; then save_state; exit 0; fi

# Restart: kill the hung instance (bracket keeps pgrep from matching itself), then ask Passenger for a new one.
pattern="[l]snode:$APP"
if [ "$DRY" = "1" ]; then
  log "dry-run: would kill '$pattern' and touch tmp/restart.txt"
else
  pkill -9 -f "$pattern" && log "killed the app instance" || log "no app instance to kill"
  touch "$APP/tmp/restart.txt"
fi

recovered=0
for _ in 1 2 3; do
  sleep 20
  if healthy; then recovered=1; break; fi
done

if [ "$recovered" = "1" ]; then
  log "restart worked"
  send_alert "mymailmarket.com was down and has been restarted" "The health check failed ${fails} times in a row, so the watchdog restarted the app. It is answering again."
  fails=0; down_since=0; last_alert=0
elif [ $(( now - last_alert )) -ge 3600 ]; then
  minutes=$(( (now - down_since) / 60 ))
  log "still down after restart"
  send_alert "mymailmarket.com is DOWN" "The site has failed its health check for about ${minutes} minutes and a restart did not help. Check cPanel (Setup Node.js App, Restart) and the process limit."
  last_alert=$now
fi
save_state
