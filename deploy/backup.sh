#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source deploy/maintenance.sh
app_id=$("${compose[@]}" ps -q app)
if [[ -z "$app_id" ]]; then echo 'Clew app is not running' >&2; exit 1; fi
trap '"${compose[@]}" start app' EXIT
# An explicit infinite graceful stop avoids killing active database writers.
docker stop --timeout=-1 "$app_id" >/dev/null
backup_stopped_app
