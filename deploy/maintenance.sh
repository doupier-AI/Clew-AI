#!/usr/bin/env bash
# Sourced by both maintenance entrypoints; keep backup and release mutually exclusive.
compose=(docker compose --env-file .env.production -f deploy/compose.yml)
exec 9>deploy/maintenance.lock.private
if ! flock -n 9; then echo 'Another backup or release is running' >&2; exit 1; fi
read_maintenance_env_path() {
  local key=$1 fallback=$2
  if [[ -f .env.production ]]; then
    local val
    val=$(grep -E "^${key}=" .env.production | tail -n 1 | cut -d= -f2- | tr -d '\r' | sed -E "s/^['\"]|['\"]$//g" || true)
    if [[ -n "$val" ]]; then
      printf '%s\n' "$val"
      return
    fi
  fi
  printf '%s\n' "$fallback"
}
resolve_backup_path() {
  printf '%s\n' "${CLEW_BACKUP_PATH:-$(read_maintenance_env_path CLEW_BACKUP_PATH /srv/clew/backups)}"
}
prepare_backup_dir() {
  local backup_path=$1
  install -d -m 700 "$backup_path"
  if [[ "$(id -u)" -eq 0 ]]; then
    local owner last_owner
    owner=$(stat -c '%u:%g' "$backup_path" 2>/dev/null || echo "")
    last_owner=""
    if [[ -e "$backup_path/last-success.json" ]]; then
      last_owner=$(stat -c '%u:%g' "$backup_path/last-success.json" 2>/dev/null || echo "")
    fi
    if [[ "$owner" != "1000:1000" || ( -n "$last_owner" && "$last_owner" != "1000:1000" ) ]]; then
      chown -R 1000:1000 "$backup_path"
    fi
  fi
}
backup_stopped_app() {
  local backup_path
  backup_path=$(resolve_backup_path)
  prepare_backup_dir "$backup_path"
  "${compose[@]}" run -T --rm --no-deps --user 1000:1000 -v "$backup_path:/backups" app node scripts/website-backup.mjs backup /data /backups </dev/null
}
backup_online_app() {
  local backup_path
  backup_path=$(resolve_backup_path)
  prepare_backup_dir "$backup_path"
  "${compose[@]}" run -T --rm --no-deps --user 1000:1000 -v "$backup_path:/backups" app node scripts/website-backup.mjs online-backup /data /backups </dev/null
}
