#!/usr/bin/env bash
# Run on the VPS from the project directory (e.g. /opt/igauto). Safe to re-run for updates.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ ! -f .env ]; then
  cp .env.example .env
  sed -i "s|^APP_SECRET=.*|APP_SECRET=$(openssl rand -hex 32)|" .env
  sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -hex 24)|" .env
  echo "Created .env with fresh secrets. Check PUBLIC_URL and APP_PORT, then run again."
  exit 0
fi
docker compose build
docker compose up -d
docker compose ps
echo "Waiting for health..."
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$(grep ^APP_PORT .env | cut -d= -f2)/healthz" >/dev/null 2>&1; then echo "igauto is up"; exit 0; fi
  sleep 2
done
echo "App did not become healthy; check: docker compose logs app" >&2
exit 1
