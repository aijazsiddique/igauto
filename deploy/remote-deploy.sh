#!/usr/bin/env bash
# Runs on the VPS as root (GitHub Actions pipes it over SSH). Expects the new code at /tmp/igauto.tgz.
# Safe to re-run: keeps .env (secrets), backups, the database and uploads (Docker volumes).
set -euo pipefail
cd /docker/igauto 2>/dev/null || { mkdir -p /docker/igauto && cd /docker/igauto; }

# Replace the code in /docker/igauto, keeping .env and backups
find /docker/igauto -mindepth 1 -maxdepth 1 ! -name .env ! -name backups -exec rm -rf {} +
tar xzf /tmp/igauto.tgz -C /docker/igauto
rm -f /tmp/igauto.tgz
mkdir -p backups

if [ ! -f .env ]; then
  umask 077
  {
    echo "PUBLIC_URL=https://igauto.aijaz.cloud"
    echo "APP_SECRET=$(openssl rand -hex 32)"
    echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
    echo "SETUP_CODE=$(openssl rand -hex 4)-$(openssl rand -hex 4)"
    echo "LOG_LEVEL=info"
    echo "GRAPH_API_VERSION=v25.0"
    echo "BROADCAST_RATE_PER_SEC=5"
    echo "ALLOW_PRIVATE_WEBHOOKS=false"
    echo "MAX_UPLOAD_MB=25"
  } > .env
  echo "Created /docker/igauto/.env with new secrets"
fi
chmod 600 .env

docker compose build --pull app
docker compose up -d --remove-orphans

echo "Waiting for igauto to be healthy..."
for i in $(seq 1 60); do
  s=$(docker inspect -f '{{.State.Health.Status}}' igauto-app-1 2>/dev/null || echo starting)
  if [ "$s" = healthy ]; then
    echo "igauto is healthy"
    docker image prune -f >/dev/null || true
    exit 0
  fi
  sleep 3
done
echo "igauto did not become healthy" >&2
docker compose ps >&2
docker compose logs --tail 80 app >&2
exit 1
