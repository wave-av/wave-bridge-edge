#!/usr/bin/env bash
# Runs smoke.mjs inside the egress image. The test source uses HTTPS, so make a throwaway certificate and
# trust it for this run only.
set -euo pipefail
export SMOKE_DIR=/tmp/smoke
mkdir -p "$SMOKE_DIR"
command -v openssl >/dev/null || { apt-get update -qq && apt-get install -y -qq openssl; } >/dev/null
ip="$(hostname -i | awk '{print $1}')"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=smoke -addext "subjectAltName=IP:$ip" \
  -keyout "$SMOKE_DIR/key.pem" -out "$SMOKE_DIR/cert.pem" 2>/dev/null
export SSL_CERT_FILE="$SMOKE_DIR/cert.pem"
exec node "$(dirname "$0")/smoke.mjs" "${1:-/t/server.mjs}"
