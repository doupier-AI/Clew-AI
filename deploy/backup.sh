#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source deploy/maintenance.sh
app_id=$("${compose[@]}" ps -q app)
if [[ -z "$app_id" ]]; then echo 'Clew app is not running' >&2; exit 1; fi
backup_online_app
