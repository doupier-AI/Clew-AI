#!/usr/bin/env bash
# Sourced by both maintenance entrypoints; keep backup and release mutually exclusive.
compose=(docker compose --env-file .env.production -f deploy/compose.yml)
exec 9>deploy/maintenance.lock.private
if ! flock -n 9; then echo 'Another backup or release is running' >&2; exit 1; fi
backup_stopped_app() {
  local backup_path=${CLEW_BACKUP_PATH:-/srv/clew/backups}
  install -d -m 700 "$backup_path"
  "${compose[@]}" run --rm --no-deps --user 0 -v "$backup_path:/backups" app node scripts/website-backup.mjs backup /data /backups
}
