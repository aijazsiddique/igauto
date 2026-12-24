#!/usr/bin/env bash
# Runs on the VPS as root. Adds igauto.aijaz.cloud to the existing caddy-proxy (Docker Manager project)
# without restarting Caddy: joins Caddy to igauto_edge, validates and hot-reloads the Caddyfile,
# and saves the same change in /docker/caddy-proxy/docker-compose.yml so it survives a re-create.
# Idempotent: does nothing when igauto is already there.
set -euo pipefail
DOMAIN=igauto.aijaz.cloud
UPSTREAM=igauto-app-1:3000
CADDY=caddy-proxy-caddy-1
COMPOSE=/docker/caddy-proxy/docker-compose.yml

docker inspect "$CADDY" >/dev/null

# 1) Network: let Caddy reach the igauto app
if ! docker inspect -f '{{json .NetworkSettings.Networks}}' "$CADDY" | grep -q '"igauto_edge"'; then
  docker network connect igauto_edge "$CADDY"
  echo "Connected $CADDY to igauto_edge"
fi

# 2) Compose file: persist the change (backup first)
if ! grep -q "$DOMAIN" "$COMPOSE"; then
  cp -a "$COMPOSE" "$COMPOSE.bak-$(date +%Y%m%d%H%M%S)"
  python3 - "$COMPOSE" "$DOMAIN" "$UPSTREAM" <<'PY'
import sys
path, domain, upstream = sys.argv[1:4]
s = open(path).read()
block = f"        {domain} {{\n        encode zstd gzip\n        reverse_proxy {upstream}\n        }}\n"
a1 = "        CADDY_EOF\n"
a2 = "      - scheduler_net\n"
a3 = "  scheduler_net:\n    name: post-scheduler_edge\n    external: true\n"
for a in (a1, a2, a3):
    if s.count(a) != 1:
        sys.exit("caddy-proxy compose file is not in the expected shape; not changing it")
s = s.replace(a1, "\n" + block + a1)
s = s.replace(a2, a2 + "      - igauto_net\n")
s = s.replace(a3, a3 + "  igauto_net:\n    name: igauto_edge\n    external: true\n")
open(path, "w").write(s)
PY
  echo "Saved igauto in $COMPOSE"
fi

# 3) Live Caddyfile: validate a copy, then graceful reload (no restart, other sites stay up)
if ! docker exec "$CADDY" grep -q "$DOMAIN" /etc/caddy/Caddyfile; then
  docker exec "$CADDY" cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak
  docker exec "$CADDY" sh -c "cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.new && printf '\n%s {\nencode zstd gzip\nreverse_proxy %s\n}\n' '$DOMAIN' '$UPSTREAM' >> /etc/caddy/Caddyfile.new"
  docker exec "$CADDY" caddy validate --config /etc/caddy/Caddyfile.new --adapter caddyfile
  docker exec "$CADDY" mv /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile
  docker exec "$CADDY" caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
  echo "Caddy reloaded with $DOMAIN"
else
  echo "Caddy already serves $DOMAIN"
fi
