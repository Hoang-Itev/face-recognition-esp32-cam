#!/usr/bin/env bash
# Run in the production checkout. Caddy keeps serving the previous UI until
# the API has passed the DB health check and the new static assets are ready.
set -euo pipefail
cd "$(dirname "$0")/.."
compose=(sudo docker compose -f docker-compose.prod.yml)
test -f .env && test -s frontend/dist/index.html || { echo 'Thiếu .env hoặc frontend/dist/index.html'; exit 1; }
previous=$(sudo docker inspect --format '{{.Image}}' attendance_api)
image=$(sudo docker inspect --format '{{.Config.Image}}' attendance_api)
[[ -n "$previous" && -n "$image" ]]
check_api() {
  sudo docker exec attendance_api python -c '
import json, urllib.request
with urllib.request.urlopen("http://127.0.0.1:8000/api/v1/health", timeout=5) as r:
    h = json.load(r)
    if h.get("status") != "ok" or not h.get("db_ok"):
        raise SystemExit("API hoặc cơ sở dữ liệu chưa sẵn sàng")
    print("API OK | DB OK")'
}
start_api() {
  "${compose[@]}" up -d --no-deps --no-build --wait --wait-timeout 120 api && check_api
}
"${compose[@]}" build api
if ! start_api; then
  echo 'API mới chưa sẵn sàng. Đang khôi phục image cũ.' >&2
  sudo docker image tag "$previous" "$image"
  start_api
  exit 1
fi
# The frontend script keeps the previous index and verifies Caddy's bind mount.
bash infra/deploy-frontend.sh
check_api
echo "KIOSK OK $(git rev-parse --short HEAD)"
