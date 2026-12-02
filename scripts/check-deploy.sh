#!/usr/bin/env bash
#
# Verify a maimai-update deployment is healthy and serving expected headers.
#
# Usage:
#   ./scripts/check-deploy.sh
#   BASE_URL=https://maidata.polarissdesu.cn ./scripts/check-deploy.sh

set -uo pipefail

BASE_URL="${BASE_URL:-https://maidata.polarissdesu.cn}"
TIMEOUT="${CHECK_TIMEOUT:-8}"
RETRIES="${CHECK_RETRIES:-1}"
failures=0

request() {
  curl -sS -o /dev/null --max-time "$TIMEOUT" --connect-timeout 3 \
    --retry "$RETRIES" --retry-delay 2 -D - "$1" 2>/dev/null
}

check_header() {
  local name="$1" url="$2" expected="$3"
  local headers
  headers="$(request "$url")" || true

  if printf '%s' "$headers" | grep -qi "$expected"; then
    echo "✓ $name"
  else
    echo "✗ $name (expected: $expected)"
    printf '%s\n' "$headers" | sed -n '1,12p' | sed 's/^/    /'
    failures=$((failures + 1))
  fi
}

check_status() {
  local name="$1" url="$2"
  local code
  code="$(curl -sS -o /dev/null --max-time "$TIMEOUT" --connect-timeout 3 \
    --retry "$RETRIES" --retry-delay 2 -w '%{http_code}' "$url" 2>/dev/null || echo 000)"

  if [ "$code" = "200" ]; then
    echo "✓ $name"
  else
    echo "✗ $name (HTTP $code)"
    failures=$((failures + 1))
  fi
}

echo "Checking $BASE_URL"
check_status "Health endpoint" "$BASE_URL/api/health"
check_header "HTML page cache" "$BASE_URL/" "cache-control: public, max-age=60"
check_header "Aggregates API cache" "$BASE_URL/api/aggregates" "cache-control: public, max-age=30"
check_header "Provinces API cache" "$BASE_URL/api/provinces" "cache-control: public, max-age=60"
check_status "History calendar API" "$BASE_URL/api/history-calendar"

if [ "$failures" -gt 0 ]; then
  echo ""
  echo "$failures check(s) failed — the running release looks stale or broken." >&2
  exit 1
fi

echo ""
echo "Deployment checks passed"
