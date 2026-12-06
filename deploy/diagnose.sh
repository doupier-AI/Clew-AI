#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

compose=(docker compose --env-file .env.production -f deploy/compose.yml)

read_env_path() {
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

sanitize_logs() {
  sed -E \
    -e 's/(["'"'"'])(cookie|set-cookie|authorization|x-api-key|x-goog-api-key|api[_-]?key|secret|token|password|passwd|access_token|refresh_token|session_token)\1[[:space:]]*:[[:space:]]*(["'"'"'])[^"'"'"']*\3/\1\2\1: \3[REDACTED]\3/gI' \
    -e 's/([?&](key|api[_-]?key|token|access_token|refresh_token|secret|auth|password|passwd|sig|signature)=)[^&[:space:]#"'"'"'<>]+/\1[REDACTED]/gI' \
    -e 's/(Bearer|Basic)[[:space:]]+[A-Za-z0-9._~+\/=-]+/\1 [REDACTED]/gI' \
    -e 's/sk-[A-Za-z0-9_-]{6,}/[REDACTED_KEY]/gI' \
    -e 's/AIza[0-9A-Za-z_-]{16,}/[REDACTED_KEY]/g' \
    -e 's/tvly-[A-Za-z0-9_-]{8,}/[REDACTED_KEY]/gI' \
    -e 's/BSA[A-Za-z0-9_-]{12,}/[REDACTED_KEY]/g' \
    -e 's/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/[REDACTED_JWT]/g' \
    -e 's/(Cookie|Set-Cookie|Authorization)[[:space:]]*[:=][[:space:]]*[^\r\n"'"'"'{}]+/\1: [REDACTED]/gI' \
    -e 's/((x-api-key|x-goog-api-key|apiKey|api_key|secret|password|passwd|token|pass)[[:space:]]*[:=][[:space:]]*["'"'"']?)[^"'"'"',;\r\n} ]+/\1[REDACTED]/gI'
}

data_path=${CLEW_DATA_PATH:-$(read_env_path CLEW_DATA_PATH /srv/clew/data)}
backup_path=${CLEW_BACKUP_PATH:-$(read_env_path CLEW_BACKUP_PATH /srv/clew/backups)}
backup_log_path=${CLEW_BACKUP_LOG_PATH:-/var/log/clew-backup.log}

echo "=== Clew System & Resource Summary ==="
date -u
uptime || true
free -m || true
df -h "$data_path" "$backup_path" / 2>/dev/null || df -h / || true

echo ""
echo "=== Container Status ==="
if [[ -f .env.production ]]; then
  "${compose[@]}" ps -a || true
  for service in app caddy; do
    cid=$("${compose[@]}" ps -a -q "$service" 2>/dev/null || true)
    if [[ -n "$cid" ]]; then
      echo "-- inspect $service ($cid) --"
      docker inspect --format 'Status={{.State.Status}} ExitCode={{.State.ExitCode}} OOMKilled={{.State.OOMKilled}} RestartCount={{.RestartCount}} StartedAt={{.State.StartedAt}} Health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" || true
    else
      echo "-- inspect $service: not found --"
    fi
  done
else
  echo ".env.production not found; skipping docker compose inspect."
fi

echo ""
echo "=== Core SQLite Sizes ==="
if [[ -d "$data_path" ]]; then
  for db_name in accounts.sqlite usage-audit.sqlite admin-telemetry.sqlite; do
    db_file="$data_path/$db_name"
    if [[ -f "$db_file" ]]; then
      db_size=$(du -h "$db_file" 2>/dev/null | awk '{print $1}' || echo "unknown")
      wal_info=""
      if [[ -f "${db_file}-wal" ]]; then
        wal_size=$(du -h "${db_file}-wal" 2>/dev/null | awk '{print $1}' || echo "unknown")
        wal_info=" (wal=${wal_size})"
      fi
      echo "sqlite_${db_name}: ${db_size}${wal_info}"
    else
      echo "sqlite_${db_name}: missing"
    fi
  done
  if [[ -d "$data_path/users" ]]; then
    users_size=$(du -sh "$data_path/users" 2>/dev/null | awk '{print $1}' || echo "unknown")
    echo "users_dir_size: ${users_size} ($data_path/users)"
  fi
else
  echo "data_dir: missing ($data_path)"
fi

echo ""
echo "=== Backup Status ==="
if [[ -f "$data_path/backup-status.json" ]]; then
  echo "data/backup-status.json:"
  cat "$data_path/backup-status.json"
  echo ""
else
  echo "data/backup-status.json: missing"
fi
if [[ -f "$backup_path/last-success.json" ]]; then
  echo "backups/last-success.json:"
  cat "$backup_path/last-success.json"
  echo ""
else
  echo "backups/last-success.json: missing"
fi
if [[ -d "$backup_path" ]]; then
  backup_total_size=$(du -sh "$backup_path" 2>/dev/null | awk '{print $1}' || echo "unknown")
  backup_dirs=()
  while IFS= read -r entry; do
    [[ -n "$entry" ]] && backup_dirs+=("$entry")
  done < <(find "$backup_path" -mindepth 1 -maxdepth 1 -type d ! -type l -printf '%f\n' 2>/dev/null | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z-[0-9a-fA-F-]{36}$' | sort || true)
  backup_count=${#backup_dirs[@]}
  echo "backup_dir_size: ${backup_total_size:-unknown} ($backup_path)"
  echo "backup_dir_count: $backup_count"
  if [[ "$backup_count" -gt 0 ]]; then
    oldest_name=${backup_dirs[0]}
    newest_name=${backup_dirs[$((backup_count - 1))]}
    echo "backup_oldest: ${oldest_name:0:24} ($oldest_name)"
    echo "backup_newest: ${newest_name:0:24} ($newest_name)"
  else
    echo "backup_oldest: none"
    echo "backup_newest: none"
  fi
else
  echo "backup_dir: missing ($backup_path)"
fi
if [[ -f "$backup_log_path" ]]; then
  log_size=$(du -h "$backup_log_path" 2>/dev/null | awk '{print $1}' || echo "unknown")
  echo "backup_log_size: ${log_size:-unknown} ($backup_log_path)"
else
  echo "backup_log_size: missing ($backup_log_path)"
fi

echo ""
echo "=== Kernel OOM Check ==="
(dmesg -T 2>/dev/null || dmesg 2>/dev/null || true) | grep -iE 'oom|out of memory|killed process' | tail -n 20 || true

echo ""
echo "=== Sanitized App & Caddy Logs (Last 15m) ==="
if [[ -f .env.production ]]; then
  ("${compose[@]}" logs --since=15m --no-color app caddy 2>&1 || true) | tail -n 300 | sanitize_logs
else
  echo ".env.production not found; skipping container logs."
fi
