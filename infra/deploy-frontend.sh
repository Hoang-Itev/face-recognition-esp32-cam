#!/usr/bin/env bash
# Run with bash as the EC2 app owner. Caddy bind-mounts frontend/dist.
set -euo pipefail
cd "$(dirname "$0")/.."
dest="$PWD/frontend/dist"
test -f "$dest/index.html" || { echo "Không thấy bản web đang chạy."; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
sudo docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$PWD/frontend:/src:ro" -v "$tmp:/out" node:22-bookworm-slim \
  sh -ec 'mkdir /tmp/build && cd /tmp/build
    cp -R /src/. .
    npm ci --no-audit --no-fund
    npm run build
    cp -R dist/. /out/'

# Keep the previous hashed assets available for open tabs and rollback.
test -s "$tmp/index.html"
test -d "$tmp/assets"
backup=$(mktemp -d "$HOME/frontend-backup.XXXXXX")
cp "$dest/index.html" "$backup/index.html"
echo "Đã lưu bản cũ tại $backup/index.html"
sudo mkdir -p "$dest/assets"
sudo cp -R "$tmp/assets/." "$dest/assets/"
for asset in "$tmp"/assets/*; do
  sudo docker exec attendance_caddy cat "/srv/frontend/assets/$(basename "$asset")" | cmp - "$asset"
done
publish() {
  sudo install -m 644 "$1" "$dest/.index-$$.tmp"
  sudo mv -f "$dest/.index-$$.tmp" "$dest/index.html"
}
publish "$tmp/index.html"
if ! sudo docker exec attendance_caddy cat /srv/frontend/index.html | cmp - "$tmp/index.html"; then
  publish "$backup/index.html"
  echo "Kiểm tra qua Caddy thất bại. Đã khôi phục giao diện cũ." >&2
  exit 1
fi
echo "DEPLOY SUCCESS $(git rev-parse --short HEAD)"
