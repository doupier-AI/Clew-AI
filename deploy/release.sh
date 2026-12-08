#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# != 1 || ! "$1" =~ @sha256:[a-f0-9]{64}$ ]]; then echo 'Pass the exact tested image digest' >&2; exit 2; fi
source deploy/maintenance.sh
docker pull "$1"
app_id=$(CLEW_IMAGE="$1" "${compose[@]}" ps --all -q app)
if [[ -n "$app_id" ]]; then
  previous_image=$(docker inspect --format='{{.Config.Image}}' "$app_id")
  printf '%s\n' "$previous_image" > deploy/previous-image.private
  docker stop --timeout=120 "$app_id" >/dev/null
  backup_image="${previous_image:-$1}"
  if ! CLEW_IMAGE="$backup_image" backup_stopped_app; then
    CLEW_IMAGE="$backup_image" "${compose[@]}" start app
    echo 'Backup failed; the previous app was restarted without changing its image' >&2
    exit 1
  fi
fi
# No push-triggered release. The operator chooses this exact image after verification.
export CLEW_IMAGE="$1"
if ! "${compose[@]}" up -d --wait app caddy </dev/null; then
  echo 'Release failed. Keep the failed image and pre-release backup for diagnosis; follow docs/WEBSITE.md to restore compatible data and image.' >&2
  exit 1
fi
printf '%s\n' "$1" > deploy/current-image.private
echo 'Release healthy. Persist this same digest in .env.production before the next maintenance operation.'
