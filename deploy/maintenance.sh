#!/usr/bin/env bash
# Sourced by both maintenance entrypoints; keep backup and release mutually exclusive.
compose=(docker compose --env-file .env.production -f deploy/compose.yml)
exec 9>deploy/maintenance.lock.private
if ! flock -n 9; then echo 'Another backup or release is running' >&2; exit 1; fi
prepare_backup_dir() {
  local backup_path=${CLEW_BACKUP_PATH:-/srv/clew/backups}
  install -d -m 700 "$backup_path"
  if [[ "$(id -u)" -eq 0 ]]; then
    chown -R 1000:1000 "$backup_path"
  fi
}
backup_stopped_app() {
  local backup_path=${CLEW_BACKUP_PATH:-/srv/clew/backups}
  prepare_backup_dir
  "${compose[@]}" run --rm --no-deps --user 1000:1000 -v "$backup_path:/backups" app node scripts/website-backup.mjs backup /data /backups
}
backup_online_app() {
  local backup_path=${CLEW_BACKUP_PATH:-/srv/clew/backups}
  prepare_backup_dir
  "${compose[@]}" run --rm --no-deps --user 1000:1000 -v "$backup_path:/backups" app node scripts/website-backup.mjs online-backup /data /backups
}
