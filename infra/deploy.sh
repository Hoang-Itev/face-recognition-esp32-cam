#!/usr/bin/env bash
# EC2, as ubuntu. First run and --full deploy both halves. Subsequent runs
# compare to the last successful release, even if someone pulled manually.
{
  set -Eeuo pipefail
  cd "$(dirname "${BASH_SOURCE[0]}")/.."
  die() { echo "LỖI • $*" >&2; exit 1; }
  [[ $# == 0 || ( $# == 1 && $1 == --full ) ]] || die 'Dùng bash infra/deploy.sh [--full]'
  [[ $(git branch --show-current) == main ]] || die 'EC2 phải ở nhánh main.'
  state=$(git rev-parse --absolute-git-dir)/attendance-release
  exec 9>"$state.lock"
  flock -n 9 || die 'Đã có một lần triển khai đang chạy.'
  git diff --quiet HEAD -- && git diff --cached --quiet || die 'Có thay đổi cục bộ trên EC2. Không ghi đè.'
  [[ -s .env && -s frontend/dist/index.html ]] || die 'Cần bản cài sẵn có .env và frontend/dist/index.html.'
  before=$(git rev-parse HEAD)
  git fetch origin main
  target=$(git rev-parse FETCH_HEAD)
  git merge-base --is-ancestor "$before" "$target" || die 'main trên EC2 có commit riêng. Hãy kiểm tra git status.'
  if [[ "$target" != "$before" ]]; then
    git merge --ff-only --no-overwrite-ignore "$target"
    # Bash has parsed this entire block before Git can replace the file.
    if ! git diff --quiet "$before" HEAD -- infra/deploy.sh; then
      exec 9>&-
      exec bash infra/deploy.sh "$@"
    fi
  fi
}

revision=$(git rev-parse --short HEAD)
previous=''
if [[ -s "$state" ]]; then previous=$(cat "$state"); fi
fe=1
be=1
if [[ ${1:-} != --full && "$previous" =~ ^[0-9a-f]{40}$ ]] &&
   git merge-base --is-ancestor "$previous" HEAD &&
   git diff --quiet "$previous" HEAD -- infra/deploy.sh; then
  if git diff --quiet "$previous" HEAD -- frontend infra/deploy-frontend.sh; then fe=0; fi
  if git diff --quiet "$previous" HEAD -- backend docker-compose.prod.yml .dockerignore; then be=0; fi
fi
echo "Bản $revision | frontend=$fe | API + 2 worker=$be"
if [[ -n "$previous" ]] && ! git diff --quiet "$previous" HEAD -- db infra/Caddyfile; then
  echo 'Có thay đổi DB hoặc Caddyfile. Kiểm tra riêng, script không chạy SQL hay nạp lại Caddy.' >&2
fi

source infra/deploy-frontend.sh
dc=(sudo docker compose -f docker-compose.prod.yml)
services=(api worker_spoof worker_scheduler)
workers=(worker_spoof worker_scheduler)
declare -A old_image image_tag
check_api() {
  sudo docker exec attendance_api python -c '
import json, urllib.request
with urllib.request.urlopen("http://127.0.0.1:8000/api/v1/health", timeout=5) as r:
    h = json.load(r)
    if h.get("status") != "ok" or not h.get("db_ok"):
        raise SystemExit("API hoặc cơ sở dữ liệu chưa sẵn sàng")
    print("API OK | DB OK")'
}
check_workers() {
  local name status
  for name in "${workers[@]}"; do
    status=$(sudo docker inspect -f '{{.State.Status}}' "attendance_$name") || return 1
    [[ $status == running ]] || { echo "$name đang ở trạng thái $status" >&2; return 1; }
  done
}
start_services() {
  local args=(up -d --no-deps --no-build --wait --wait-timeout 120 "$@")
  "${dc[@]}" "${args[@]}" api || return 1
  check_api || return 1
  "${dc[@]}" "${args[@]}" "${workers[@]}" || return 1
  sleep 3
  check_workers
}

stage=$(mktemp -d)
retag=0
switched=0
cleanup() {
  local rc=$? name failed=0 tag_failed=0
  trap - EXIT INT TERM HUP
  set +e
  if (( rc != 0 )); then
    echo "Triển khai $revision chưa thành công." >&2
    if (( web_changed )); then restore_web || failed=1; fi
    if (( retag )); then
      for name in "${services[@]}"; do
        sudo docker image tag "${old_image[$name]}" "${image_tag[$name]}" || tag_failed=1
      done
      if (( tag_failed )); then failed=1; fi
      if (( switched && !tag_failed )); then
        echo 'Đang khởi động lại API và worker bằng các image cũ.'
        start_services --force-recreate || failed=1
      fi
    fi
    if (( failed )); then
      echo 'CẢNH BÁO • Khôi phục chưa hoàn tất. Kiểm tra sudo docker ps -a và chạy lại với --full.' >&2
    elif (( switched || web_changed )); then
      echo 'Đã khôi phục bản ứng dụng trước. Git vẫn ở bản mới để có thể thử lại.'
    fi
  fi
  rm -rf -- "$stage"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
"${dc[@]}" config --quiet
# Finish both builds before changing the running services.
if (( fe )); then build_web "$stage"; fi
if (( be )); then
  for name in "${services[@]}"; do
    old_image[$name]=$(sudo docker inspect -f '{{.Image}}' "attendance_$name")
    image_tag[$name]=$(sudo docker inspect -f '{{.Config.Image}}' "attendance_$name")
    [[ -n ${old_image[$name]} && -n ${image_tag[$name]} ]] || die "Thiếu image $name"
  done
  retag=1
  "${dc[@]}" build "${services[@]}"
  switched=1
  start_services
else
  check_api
  check_workers
fi
if (( fe )); then publish_web "$stage"; fi
check_api
check_workers
[[ $(git rev-parse HEAD) == "$target" ]] || die 'HEAD đã đổi trong lúc triển khai.'
printf '%s\n' "$target" > "$state.tmp"
mv -f "$state.tmp" "$state"
trap - EXIT INT TERM HUP
rm -rf -- "$stage"
echo "DEPLOY OK $revision"
