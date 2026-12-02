#!/usr/bin/env bash
#
# Deploy maimai-update (SvelteKit) to Linux server.
#
# Release-based atomic deployment (modeled after blog/scripts/deploy.sh):
# - build locally
# - rsync build/ + scripts/ + package.json into a new remote release directory
# - symlink shared data/ directory into the release
# - reuse (hard-link) or install production deps on Linux (avoids recompiling better-sqlite3 when unchanged)
# - atomically move the `current` symlink
# - reload PM2, wait for /api/health readiness, and run post-deploy verification
# - automatically roll back if verification fails
# - prune old releases
#
# Prerequisites on server:
#   - Node.js 20+, npm, PM2
#   - Build tools: build-essential, python3 (for better-sqlite3)
#
# Usage:
#   ./deploy.sh
#
# Optional env:
#   SERVER=saba REMOTE_DIR=/home/polariss/maimai-update SSH_PORT=2222 APP_NAME=maimai-update APP_PORT=3001 KEEP_RELEASES=5 ./deploy.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SERVER="${SERVER:-saba}"
REMOTE_DIR="${REMOTE_DIR:-/home/polariss/maimai-update}"
SSH_PORT="${SSH_PORT:-2222}"
APP_NAME="${APP_NAME:-maimai-update}"
APP_PORT="${APP_PORT:-3001}"
KEEP_RELEASES="${KEEP_RELEASES:-5}"

GIT_SHA="$(git rev-parse --short HEAD 2>/dev/null || echo nogit)"
DIRTY_COUNT="$(git status --porcelain 2>/dev/null | wc -l | tr -d ' ')"
DIRTY_SUFFIX=""
if [ "$DIRTY_COUNT" -gt 0 ]; then
  DIRTY_SUFFIX="-dirty$DIRTY_COUNT"
  echo "⚠ Working tree has $DIRTY_COUNT uncommitted change(s); release will be marked '$DIRTY_SUFFIX'."
  if [ "${REQUIRE_CLEAN:-0}" = "1" ]; then
    echo "REQUIRE_CLEAN=1 is set — aborting."
    exit 1
  fi
fi
RELEASE_ID="$(date +%Y%m%d%H%M%S)-$GIT_SHA$DIRTY_SUFFIX"
RELEASE_DIR="$REMOTE_DIR/releases/$RELEASE_ID"
CURRENT_LINK="$REMOTE_DIR/current"

# Use a shared SSH socket so all commands reuse one authenticated connection.
SSH_SOCKET="$(mktemp -d)/ssh-control.sock"
SSH_OPTS=(
  -p "$SSH_PORT"
  -o "ControlPath=$SSH_SOCKET"
  -o "ControlMaster=auto"
  -o "ControlPersist=60"
  -o ServerAliveInterval=15
  -o ServerAliveCountMax=3
  -o TCPKeepAlive=yes
)
RSYNC_SSH="ssh -p $SSH_PORT -o ControlPath=$SSH_SOCKET -o ControlMaster=auto -o ControlPersist=60 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o TCPKeepAlive=yes"
SSH_CMD=(ssh "${SSH_OPTS[@]}" "$SERVER")

DEPLOY_OK=0
SWITCHED=0
PREV_RELEASE=""

cleanup() {
  local status=$?
  if [ "$DEPLOY_OK" != "1" ]; then
    echo ""
    echo "⚠ Deploy did not finish (exit $status)."
    if [ "$SWITCHED" = "1" ] && [ -n "$PREV_RELEASE" ]; then
      echo "  Rolling back current symlink to $PREV_RELEASE..."
      "${SSH_CMD[@]}" "ln -sfn '$PREV_RELEASE' '$CURRENT_LINK.tmp' && \
        mv -Tf '$CURRENT_LINK.tmp' '$CURRENT_LINK' && \
        APP_NAME='$APP_NAME' APP_DIR='$REMOTE_DIR' PORT='$APP_PORT' pm2 startOrReload '$REMOTE_DIR/ecosystem.config.cjs' --update-env && \
        pm2 save" || echo "  ✗ Automatic rollback failed — run ./scripts/rollback.sh manually."
    elif [ "$SWITCHED" = "1" ]; then
      echo "  current symlink was already switched (no previous release to roll back to)."
    else
      echo "  current symlink was NOT switched; the live release is unchanged."
      echo "  Partial release (safe to delete): $RELEASE_DIR"
    fi
  fi
  rm -rf "$(dirname "$SSH_SOCKET")"
}
trap cleanup EXIT

echo "=== Building locally ==="
bun run build

echo ""
echo "=== Preparing remote release $RELEASE_ID ==="
PREV_RELEASE="$("${SSH_CMD[@]}" "[ -L '$CURRENT_LINK' ] && readlink -e '$CURRENT_LINK' 2>/dev/null || true")"
"${SSH_CMD[@]}" "mkdir -p '$RELEASE_DIR' '$REMOTE_DIR/data' '$REMOTE_DIR/logs'"

echo ""
echo "=== Syncing build & scripts to $SERVER:$RELEASE_DIR ==="
rsync -avz --partial --timeout=120 -e "$RSYNC_SSH" --delete \
  --link-dest="$CURRENT_LINK" \
  --exclude='data' \
  --exclude='node_modules' \
  build scripts package.json .npmrc \
  "$SERVER:$RELEASE_DIR/"

echo ""
echo "=== Syncing runtime config ==="
rsync -avz -e "$RSYNC_SSH" \
  ecosystem.config.cjs \
  "$SERVER:$REMOTE_DIR/"

echo ""
echo "=== Linking shared data & installing runtime deps ==="
"${SSH_CMD[@]}" "set -euo pipefail
ln -sfn '$REMOTE_DIR/data' '$RELEASE_DIR/data'
NEW_PKG='$RELEASE_DIR/package.json'
OLD_PKG='$CURRENT_LINK/package.json'
OLD_MODS='$CURRENT_LINK/node_modules'
if [ -f \"\$OLD_PKG\" ] && [ -d \"\$OLD_MODS\" ] && cmp -s \"\$NEW_PKG\" \"\$OLD_PKG\"; then
  echo '  package.json unchanged — hard-linking node_modules from active release'
  cp -al \"\$OLD_MODS\" '$RELEASE_DIR/node_modules'
else
  cd '$RELEASE_DIR'
  npm install --omit=dev
fi"

echo ""
echo "=== Activating release ==="
"${SSH_CMD[@]}" "ln -sfn '$RELEASE_DIR' '$CURRENT_LINK.tmp' && \
  mv -Tf '$CURRENT_LINK.tmp' '$CURRENT_LINK'"
SWITCHED=1

echo ""
echo "=== Reloading PM2 ==="
"${SSH_CMD[@]}" "set -euo pipefail
CURRENT_CWD=\$(pm2 jlist 2>/dev/null | node -e \"const l=JSON.parse(require('fs').readFileSync(0,'utf8'));const a=l.find(p=>p.name==='$APP_NAME');console.log(a?.pm2_env?.pm_cwd||'')\" 2>/dev/null || true)
if [ -n \"\$CURRENT_CWD\" ] && [ \"\$CURRENT_CWD\" != '$CURRENT_LINK' ]; then
  echo \"  PM2 cwd changed (\$CURRENT_CWD -> $CURRENT_LINK) — recreating process\"
  pm2 delete '$APP_NAME'
fi
APP_NAME='$APP_NAME' APP_DIR='$REMOTE_DIR' PORT='$APP_PORT' pm2 startOrReload '$REMOTE_DIR/ecosystem.config.cjs' --update-env
pm2 save"

echo ""
echo "=== Waiting for server readiness ==="
"${SSH_CMD[@]}" "for i in \$(seq 1 30); do
  if curl -fsS --max-time 2 http://127.0.0.1:${APP_PORT}/api/health >/dev/null 2>&1; then
    echo '  Server is ready'
    exit 0
  fi
  sleep 0.5
done
echo '  Server did not become ready within 15s' >&2
exit 1"

echo ""
echo "=== Verifying live release ==="
"${SSH_CMD[@]}" "BASE_URL=http://127.0.0.1:${APP_PORT} bash -s" < "$SCRIPT_DIR/scripts/check-deploy.sh"

echo ""
echo "=== Pruning old releases ==="
"${SSH_CMD[@]}" "cd '$REMOTE_DIR/releases' && \
  ls -1dt */ 2>/dev/null | tail -n +$((KEEP_RELEASES + 1)) | xargs -r rm -rf"

DEPLOY_OK=1

echo ""
echo "=== Done: $RELEASE_ID ==="
