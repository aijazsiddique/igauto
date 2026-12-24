#!/bin/bash
# Seed the local test instance (test-only credentials for a throwaway local DB)
set -e
B=http://localhost:3100
J=/tmp/cj.txt; rm -f $J
H=(-H 'Content-Type: application/json' -H 'X-Requested-With: igauto' -b $J -c $J)
curl -s "${H[@]}" -X POST $B/api/auth/setup -d '{"email":"owner@example.test","password":"local-test-pass-123","name":"Aijaz"}' >/dev/null
curl -s "${H[@]}" -X PUT $B/api/v1/settings/meta-app -d '{"app_id":"1234567890123","app_secret":"abcdef0123456789abcdef0123456789"}' >/dev/null
# OAuth: start -> mock authorize -> callback
L=$(curl -s -o /dev/null -w '%{redirect_url}' -b $J -c $J $B/oauth/instagram/start)
CB=$(curl -s -o /dev/null -w '%{redirect_url}' "$L")
curl -s -o /dev/null -w 'callback -> %{redirect_url}\n' -b $J -c $J "${CB%#_}"
