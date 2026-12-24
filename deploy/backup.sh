#!/usr/bin/env bash
# Nightly DB backup, e.g. crontab: 15 3 * * * /opt/igauto/deploy/backup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p backups
docker compose exec -T db pg_dump -U igauto -d igauto | gzip > "backups/igauto-$(date +%F).sql.gz"
find backups -name 'igauto-*.sql.gz' -mtime +14 -delete
