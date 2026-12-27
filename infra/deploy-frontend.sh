#!/usr/bin/env bash
# May also be sourced by deploy.sh to build before restarting the API.
web_changed=0
build_web() {
  local out=$1
  echo 'Đang build frontend bằng Node 22 trong Docker...'
  sudo docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$PWD/frontend:/src:ro" -v "$out:/out" node:22-bookworm-slim \
    sh -ec 'mkdir /tmp/build && cd /tmp/build
      tar -C /src --exclude=./dist --exclude=./node_modules -cf /tmp/src.tar .
      tar -xf /tmp/src.tar
      npm ci --no-audit --no-fund
      npm run build
      cp -R dist/. /out/'
  test -s "$out/index.html"
  test -d "$out/assets"
}

# Caddy bind-mounts dist. Replace individual files, with index.html last.
put_web_file() {
  local src=$1 path=$2 dest="$PWD/frontend/dist/$2"
  sudo install -D -m 644 "$src" "$dest.tmp-$$" || return 1
  sudo mv -f -- "$dest.tmp-$$" "$dest" || return 1
  sudo docker exec attendance_caddy cat "/srv/frontend/$path" | cmp - "$src"
}
publish_web() {
  local out=$1 file path
  web_backup=$(mktemp -d "$HOME/frontend-backup.XXXXXX")
  cp frontend/dist/index.html "$web_backup/index.html"
  echo "Đã lưu bản cũ tại $web_backup/index.html"
  web_changed=1
  while IFS= read -r -d '' file; do
    path=${file#"$out/"}
    if [[ -f frontend/dist/$path ]]; then
      mkdir -p "$web_backup/$(dirname "$path")"
      cp "frontend/dist/$path" "$web_backup/$path"
    fi
    put_web_file "$file" "$path"
  done < <(find "$out" -type f ! -path "$out/index.html" -print0)
  put_web_file "$out/index.html" index.html
}
restore_web() {
  local file path failed=0
  while IFS= read -r -d '' file; do
    path=${file#"$web_backup/"}
    put_web_file "$file" "$path" || failed=1
  done < <(find "$web_backup" -type f ! -path "$web_backup/index.html" -print0)
  put_web_file "$web_backup/index.html" index.html || failed=1
  return "$failed"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  set -euo pipefail
  cd "$(dirname "$0")/.."
  test -s frontend/dist/index.html || { echo 'Không thấy bản web đang chạy.'; exit 1; }
  tmp=$(mktemp -d)
  finish_web() {
    local rc=$?
    if (( rc && web_changed )); then
      restore_web || echo "Kiểm tra lại giao diện cũ." >&2
    fi
    rm -rf -- "$tmp"
    exit "$rc"
  }
  trap finish_web EXIT
  build_web "$tmp"
  publish_web "$tmp"
  echo "DEPLOY SUCCESS $(git rev-parse --short HEAD)"
fi
