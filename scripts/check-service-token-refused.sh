#!/usr/bin/env bash
set -euo pipefail

retry_count="${RETRY_COUNT:-5}"
retry_delay_seconds="${RETRY_DELAY_SECONDS:-10}"

body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT

status="000"
code=""

attempt=1
while (( attempt <= retry_count )); do
  # Retry to absorb deploy propagation delay and transient 5xx/000 responses right after a deploy.
  : > "$body_file"
  status="$(curl -sS --max-time 30 -o "$body_file" -w '%{http_code}' \
    -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
    -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
    "$CF_ACCESS_READINESS_ORIGIN/api/articles")" || status="000"

  code="$(jq -r '.error.code // empty' "$body_file" 2>/dev/null)" || code=""

  if [[ "$status" == "403" && "$code" == "FORBIDDEN" ]]; then
    exit 0
  fi

  if (( attempt < retry_count )); then
    sleep "$retry_delay_seconds"
  fi
  attempt=$((attempt + 1))
done

echo "::error::Expected the Service Token to be refused with 403 (FORBIDDEN) by the articles API, but got status=$status code=$code"
exit 1
