#!/usr/bin/env bash
# One known-good application release, independent of Git HEAD and rolling slots.
set -Eeuo pipefail
die() { echo "LỖI • $*" >&2; exit 1; }
[[ $# == 1 ]] || die 'Dùng bash infra/stable.sh save|check|restore'
case $1 in save|check|restore) ;; *) die 'Chọn save, check hoặc restore.' ;; esac
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
bundle="$HOME/attendance-stable"
if [[ "$here" == "$bundle" ]]; then
  cd "$HOME/app"
else
  cd "$here/.."
fi
state=$(git rev-parse --absolute-git-dir)/attendance-release
exec 9>"$state.lock"
flock -n 9 || die 'Đang deploy, sao lưu hoặc rollback.'
if [[ $1 == save ]]; then
  [[ ! -e $bundle && ! -L $bundle ]] || die "Đã có $bundle. Không ghi đè."
  # Same filesystem for atomic publication. Only ubuntu can read the bundle.
  umask 077
  export TMPDIR="$HOME"
fi

manifest() (
  cd "$1"
  [[ -z $(find . ! -type d ! -type f -print -quit) ]] || exit 1
  find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
)
verify() {
  local dir=$1
  [[ -d "$dir/web/assets" && -s "$dir/web/index.html" && -s "$dir/images.tar.gz" &&
     -s "$dir/SHA256SUMS" && -s "$dir/created" ]] || die 'Thiếu bản cố định hoặc thiếu file.'
  manifest "$dir" | cmp - "$dir/SHA256SUMS" || die 'Bản cố định không khớp checksum.'
  sha256sum --quiet -c "$dir/compose.sha256" || die 'Compose production đã thay đổi. Hãy kiểm tra tương thích trước.'
  if [[ -s "$dir/models.sha256" ]] && ! sha256sum --quiet -c "$dir/models.sha256"; then
    die 'Model ONNX đã thay đổi hoặc bị thiếu. So sánh với bản lưu trong ~/attendance-stable/backend/weights/.'
  fi
  echo "Bản đã lưu • $(cat "$dir/created")"
  if [[ -s "$dir/revision" ]]; then echo "Mốc deploy đã ghi nhận • $(cat "$dir/revision")"; fi
}
if [[ $1 != save ]]; then
  verify "$bundle"
  if [[ $1 == check ]]; then
    echo 'STABLE OK • File lưu và checksum hợp lệ. Chưa chạy khôi phục.'
    exit 0
  fi
fi

[[ -s .env && -s frontend/dist/index.html ]] || die 'Cần bản cài có .env và frontend/dist/index.html.'
revision='bản cố định'
action=$1
source "$here/release-lib.sh"
read_images
if [[ $1 == save ]]; then
  check_api
  check_workers
  available=$(df -Pk "$stage" | awk 'END {print $4}')
  data_kb=$(du -skL frontend/dist backend/weights | awk '{sum+=$1} END {print sum}')
  (( available > data_kb + 524288 )) || die 'Không đủ dung lượng để lưu web và model an toàn.'
  mkdir "$stage/web"
  cp -R frontend/dist/. "$stage/web/"
  sudo docker exec attendance_caddy cat /srv/frontend/index.html | cmp - "$stage/web/index.html" ||
    die 'Caddy không phục vụ đúng giao diện trong frontend/dist.'
  # A Git pull can be newer than the running build. HEAD is not evidence.
  : > "$stage/revision"
  if [[ -s "$state" ]] && grep -Eq '^[0-9a-f]{40}$' "$state"; then cat "$state" > "$stage/revision"; fi
  date -u '+%Y-%m-%d %H:%M:%S UTC' > "$stage/created"
  sha256sum docker-compose.prod.yml > "$stage/compose.sha256"
  mkdir -p "$stage/backend/weights"
  # Save the model files, never the .env file, certificates or employee data.
  models=(backend/weights/*.onnx)
  [[ -f ${models[0]} ]] || die 'Không tìm thấy model ONNX.'
  cp -- "${models[@]}" "$stage/backend/weights/"
  (cd "$stage" && sha256sum backend/weights/*.onnx) > "$stage/models.sha256"
  cp "$here"/{stable,release-lib,deploy-frontend}.sh "$stage/"
  # Use dedicated names so a future docker load cannot retag the live services.
  pins=()
  for name in "${services[@]}"; do
    pin="attendance-stable-$name:demo"
    [[ ${old_image[$name]} =~ ^sha256:[0-9a-f]{64}$ ]] || die "ID image $name không hợp lệ."
    echo "${old_image[$name]}" > "$stage/$name.id"
    sudo docker image tag "${old_image[$name]}" "$pin"
    pins+=("$pin")
  done
  echo 'Đang nén image API và hai worker. Giữ cửa sổ SSH đến khi thấy STABLE SAVED.'
  # Bound the output so a low-disk EC2 server keeps some working space.
  free_kb=$(df -Pk "$stage" | awk 'END {print $4}')
  (( free_kb > 524288 )) || die 'Ổ đĩa còn dưới 512 MiB.'
  sudo docker image save "${pins[@]}" |
    (ulimit -f "$((free_kb - 524288))"; gzip -1 > "$stage/images.tar.gz")
  tar -tzf "$stage/images.tar.gz" | grep -Ex '(\./)?manifest.json' >/dev/null ||
    die 'Không đọc được archive Docker.'
  manifest "$stage" > "$stage/SHA256SUMS"
  verify "$stage"
  for name in "${services[@]}"; do
    [[ $(sudo docker inspect -f '{{.Image}}' "attendance_$name") == "${old_image[$name]}" ]] ||
      die "Image $name đã đổi trong lúc sao lưu."
  done
  sudo docker exec attendance_caddy cat /srv/frontend/index.html | cmp - "$stage/web/index.html"
  mv -nT "$stage" "$bundle"
  [[ ! -e $stage ]] || die 'Đã có thư mục đích. Không ghi đè.'
  echo "STABLE SAVED • $bundle"
  du -sh "$bundle"
  exit 0
fi

# Restore the saved runtime, even if Docker's local image cache was pruned.
declare -A wanted
need_load=0
backend=0
for name in "${services[@]}"; do
  wanted[$name]=$(cat "$bundle/$name.id")
  [[ ${wanted[$name]} =~ ^sha256:[0-9a-f]{64}$ ]] || die "ID image $name không hợp lệ."
  if [[ ${wanted[$name]} != "${old_image[$name]}" ]]; then backend=1; fi
  if ! sudo docker image inspect "${wanted[$name]}" >/dev/null 2>&1; then need_load=1; fi
done
if (( need_load )); then
  echo 'Đang nạp lại image từ file nén...'
  gzip -dc "$bundle/images.tar.gz" | sudo docker image load
fi
for name in "${services[@]}"; do
  sudo docker image inspect "${wanted[$name]}" >/dev/null || die "Thiếu image $name."
done
web=0
while IFS= read -r -d '' file; do
  if ! cmp -s "$file" "frontend/dist/${file#"$bundle/web/"}"; then web=1; break; fi
done < <(find "$bundle/web" -type f -print0)
if (( backend )); then
  pin_current_images "attendance-recovery" "latest"
  retag=1
  for name in "${services[@]}"; do
    sudo docker image tag "${wanted[$name]}" "${image_tag[$name]}"
  done
  switched=1
  start_services --force-recreate
  for name in "${services[@]}"; do
    [[ $(sudo docker inspect -f '{{.Image}}' "attendance_$name") == "${wanted[$name]}" ]] ||
      die "$name chưa chạy đúng image đã lưu."
  done
fi
if (( web )); then publish_web "$bundle/web"; fi
sudo docker exec attendance_caddy cat /srv/frontend/index.html | cmp - "$bundle/web/index.html"
check_api
check_workers
if (( backend || web )); then
  # Invalidate the unrelated rolling slot. Force the next deploy to reconcile
  # both frontend and backend, regardless of Git pulls or manual builds.
  : > "$state.next.$$"
  mv -Tf "$state.next.$$" "$state"
fi
trap - EXIT INT TERM HUP
rm -rf -- "$stage"
echo "STABLE RESTORED • frontend=$web | API + 2 worker=$backend"
