#!/usr/bin/env bash
# Build and activate a release on the EC2 server. Run as root.
#   release.sh build <source.tgz> <id>   install, check and build (live site untouched)
#   release.sh activate <id>             switch to it, health-check, roll back on failure
#   release.sh rollback                  return to the previous release
set -Eeuo pipefail
ROOT=/srv/mymailmarket; USER_=mymailmarket
ENV_BUILD=/etc/mymailmarket/build.env   # NEXT_PUBLIC_* values only: they are inlined at build time

as_app() { runuser -u "$USER_" -- env HOME="$ROOT" NEXT_TELEMETRY_DISABLED=1 "$@"; }
healthy() {
  for _ in $(seq 1 30); do
    curl -fsS -m 5 http://127.0.0.1:3000/api/health >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}
point_to() { ln -sfn "$1" "$ROOT/current.new" && mv -Tf "$ROOT/current.new" "$ROOT/current"; systemctl restart mymailmarket; }

case "${1:-}" in
build)
  src=$2; id=$3; dir="$ROOT/releases/$id"
  [[ "$id" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "bad release id" >&2; exit 1; }
  [ ! -e "$dir" ] || { echo "release $id already exists" >&2; exit 1; }
  install -d -o "$USER_" -g "$USER_" "$dir"
  tar -xzf "$src" -C "$dir" --no-same-owner && chown -R "$USER_:$USER_" "$dir"
  cd "$dir"
  as_app npm ci --include=dev --no-audit --no-fund
  # The three checks do not depend on each other.
  pids=()
  for check in typecheck lint test; do as_app npm run -s "$check" > "/tmp/mm-$check.log" 2>&1 & pids+=("$check:$!"); done
  failed=0
  for p in "${pids[@]}"; do
    if wait "${p#*:}"; then echo "PASS ${p%%:*}"; else echo "FAIL ${p%%:*}"; tail -40 "/tmp/mm-${p%%:*}.log"; failed=1; fi
  done
  [ "$failed" = 0 ] || exit 1
  set -a; . "$ENV_BUILD"; set +a
  NODE_ENV=production as_app npm run build
  echo "BUILT $id" ;;
activate)
  dir="$ROOT/releases/$2"; [ -f "$dir/.next/BUILD_ID" ] || { echo "$2 is not built" >&2; exit 1; }
  old=$(readlink "$ROOT/current" || true)
  point_to "$dir"
  if healthy; then
    [ -z "$old" ] || [ "$old" = "$dir" ] || ln -sfn "$old" "$ROOT/previous"
    echo "LIVE $2"
  else
    journalctl -u mymailmarket -n 40 --no-pager
    if [ -n "$old" ]; then point_to "$old"; echo "health check failed; rolled back to $(basename "$old")" >&2
    else echo "health check failed; no earlier release to return to" >&2; fi
    exit 1
  fi ;;
rollback)
  prev=$(readlink "$ROOT/previous"); cur=$(readlink "$ROOT/current")
  point_to "$prev"; ln -sfn "$cur" "$ROOT/previous"
  healthy && echo "LIVE $(basename "$prev")" ;;
*) echo "usage: release.sh build <tgz> <id> | activate <id> | rollback" >&2; exit 2 ;;
esac
