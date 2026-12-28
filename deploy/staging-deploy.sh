#!/usr/bin/env bash
# Runs on the VPS (from the Docker Manager project "igauto-staging-deployer") with the new code in $SRC.
# Builds a separate test copy of igauto at https://igauto-test.aijaz.cloud:
#   - Docker project igauto-staging in /docker/igauto-staging, own database and volumes
#   - Configuration copied from production once: settings (Meta app, Apify), users, Instagram accounts, API keys.
#     It needs production's APP_SECRET to read the copied (encrypted) tokens; that stays in .env on the VPS.
#     No jobs, contacts, automations or outgoing webhooks are copied, so the test copy sends nothing on its own.
#   - Caddy gets a live route for igauto-test.aijaz.cloud (graceful reload; not saved in caddy-proxy's compose file,
#     so it goes away if caddy-proxy is re-created).
# Then it runs the live competitor check if CHECK_USERNAMES is set, and the read-only insights check.
set -euo pipefail
SRC=${SRC:?}
DIR=/docker/igauto-staging
PROD_ENV=/docker/igauto/.env
DOMAIN=igauto-test.aijaz.cloud
UPSTREAM=igauto-staging-app-1:3000
CADDY=caddy-proxy-caddy-1
DC="docker compose -p igauto-staging -f docker-compose.yml -f deploy/docker-compose.staging.yml"

mkdir -p "$DIR"
cd "$DIR"
find "$DIR" -mindepth 1 -maxdepth 1 ! -name .env -exec rm -rf {} +
tar cf - -C "$SRC" --exclude=.git . | tar xf - -C "$DIR"

first_run=false
if [ ! -f .env ]; then
  first_run=true
  umask 077
  app_secret=$(grep '^APP_SECRET=' "$PROD_ENV" | cut -d= -f2-)
  {
    echo "PUBLIC_URL=https://$DOMAIN"
    echo "APP_SECRET=$app_secret"
    echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
    echo "LOG_LEVEL=info"
    grep -E '^(GRAPH_API_VERSION|MAX_UPLOAD_MB)=' "$PROD_ENV" || true
    echo "ALLOW_PRIVATE_WEBHOOKS=false"
  } > .env
  echo "Created $DIR/.env (APP_SECRET copied from production)"
fi
chmod 600 .env

$DC build --pull app
$DC up -d --remove-orphans

echo "Waiting for igauto-staging to be healthy..."
ok=false
for i in $(seq 1 60); do
  s=$(docker inspect -f '{{.State.Health.Status}}' igauto-staging-app-1 2>/dev/null || echo starting)
  if [ "$s" = healthy ]; then ok=true; break; fi
  sleep 3
done
if [ "$ok" != true ]; then
  $DC ps
  $DC logs --tail 80 app
  echo "igauto-staging did not become healthy"
  exit 1
fi
echo "igauto-staging is healthy"

# Copy configuration from production (first run, or when COPY_CONFIG=1)
if [ "$first_run" = true ] || [ "${COPY_CONFIG:-0}" = 1 ]; then
  docker exec igauto-db-1 pg_dump -U igauto -d igauto --data-only --no-owner \
    -t settings -t users -t ig_accounts -t api_keys > /tmp/igauto-config.sql
  docker exec -i igauto-staging-db-1 psql -q -v ON_ERROR_STOP=1 -U igauto -d igauto <<'SQL'
TRUNCATE settings, users, sessions, ig_accounts, api_keys CASCADE;
SQL
  docker exec -i igauto-staging-db-1 psql -q -v ON_ERROR_STOP=1 -U igauto -d igauto < /tmp/igauto-config.sql
  rm -f /tmp/igauto-config.sql
  docker exec -i igauto-staging-db-1 psql -q -v ON_ERROR_STOP=1 -U igauto -d igauto <<'SQL'
DELETE FROM jobs WHERE type NOT IN ('maintenance.daily', 'accounts.refresh_tokens', 'competitors.tick');
UPDATE outgoing_webhooks SET active = false;
SQL
  echo "Copied settings, users, Instagram accounts and API keys from production"
  docker exec igauto-staging-db-1 psql -t -U igauto -d igauto -c "SELECT 'accounts: ' || count(*) FROM ig_accounts" -c "SELECT 'users: ' || count(*) FROM users"
fi

# Caddy route (live only)
if ! docker inspect -f '{{json .NetworkSettings.Networks}}' "$CADDY" | grep -q '"igauto_staging_edge"'; then
  docker network connect igauto_staging_edge "$CADDY"
  echo "Connected $CADDY to igauto_staging_edge"
fi
if ! docker exec "$CADDY" grep -q "$DOMAIN" /etc/caddy/Caddyfile; then
  docker exec "$CADDY" cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-staging
  docker exec "$CADDY" sh -c "cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.new && printf '\n%s {\nencode zstd gzip\nreverse_proxy %s\n}\n' '$DOMAIN' '$UPSTREAM' >> /etc/caddy/Caddyfile.new"
  docker exec "$CADDY" caddy validate --config /etc/caddy/Caddyfile.new --adapter caddyfile
  docker exec "$CADDY" mv /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile
  docker exec "$CADDY" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
  echo "Caddy reloaded with $DOMAIN"
else
  echo "Caddy already serves $DOMAIN"
fi

for i in $(seq 1 20); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "https://$DOMAIN/healthz" || true)
  [ "$code" = 200 ] && break
  sleep 6
done
echo "https://$DOMAIN/healthz -> ${code:-none}"

if [ -n "${CHECK_USERNAMES:-}" ]; then
  docker exec igauto-staging-app-1 node dist/server/cli/competitor-check.js $CHECK_USERNAMES || echo "live check exited with an error"
fi
# Read-only insights check against the real Instagram API (asks for metrics, changes nothing)
if [ "${INSIGHTS_CHECK:-1}" = 1 ]; then
  docker exec igauto-staging-app-1 node dist/server/cli/insights-check.js || echo "insights check exited with an error"
fi
docker image prune -f >/dev/null || true
echo "STAGING DEPLOY OK"
