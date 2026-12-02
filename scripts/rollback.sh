#!/usr/bin/env bash
#
# Roll back maimai-update to a previous healthy release.
#
# Usage:
#   ./scripts/rollback.sh                 # previous complete release
#   ./scripts/rollback.sh 20261202120000  # matching release prefix
#
# Optional env:
#   SERVER=saba REMOTE_DIR=/home/polariss/maimai-update SSH_PORT=2222 APP_NAME=maimai-update APP_PORT=3001 ./scripts/rollback.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SERVER="${SERVER:-saba}"
REMOTE_DIR="${REMOTE_DIR:-/home/polariss/maimai-update}"
SSH_PORT="${SSH_PORT:-2222}"
APP_NAME="${APP_NAME:-maimai-update}"
APP_PORT="${APP_PORT:-3001}"
TARGET="${1:-}"

SSH_CMD=(ssh -p "$SSH_PORT" "$SERVER")

"${SSH_CMD[@]}" "set -euo pipefail
ACTIVE=\$(readlink -f '$REMOTE_DIR/current' 2>/dev/null || true)
RELEASE=''
if [ -n '$TARGET' ]; then
  RELEASE=\$(ls -1d '$REMOTE_DIR/releases/$TARGET'* 2>/dev/null | head -n 1 || true)
else
  for dir in \$(ls -1dt '$REMOTE_DIR/releases'/*/ 2>/dev/null); do
    dir=\${dir%/}
    [ \"\$dir\" = \"\$ACTIVE\" ] && continue
    if [ -f \"\$dir/build/index.js\" ] && [ -d \"\$dir/node_modules\" ]; then
      RELEASE=\"\$dir\"
      break
    fi
  done
fi

if [ -z \"\$RELEASE\" ] || [ ! -f \"\$RELEASE/build/index.js\" ] || [ ! -d \"\$RELEASE/node_modules\" ]; then
  echo 'No valid rollback release found.' >&2
  exit 1
fi

ln -sfn \"\$RELEASE\" '$REMOTE_DIR/current.tmp'
mv -Tf '$REMOTE_DIR/current.tmp' '$REMOTE_DIR/current'
APP_NAME='$APP_NAME' APP_DIR='$REMOTE_DIR' PORT='$APP_PORT' pm2 startOrReload '$REMOTE_DIR/ecosystem.config.cjs' --update-env
pm2 save

for i in \$(seq 1 30); do
  if curl -fsS --max-time 2 http://127.0.0.1:${APP_PORT}/api/health >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

echo \"Rolled back to \$(basename \"\$RELEASE\")\""

"${SSH_CMD[@]}" "BASE_URL=http://127.0.0.1:${APP_PORT} bash -s" < "$SCRIPT_DIR/check-deploy.sh"
