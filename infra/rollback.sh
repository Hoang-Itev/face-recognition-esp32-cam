#!/usr/bin/env bash
# Restore one actual EC2 deployment. This never fetches or checks out Git.
set -Eeuo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
die() { echo "LỖI • $*" >&2; exit 1; }
[[ $# == 0 || ( $# == 1 && $1 == --check ) ]] || die 'Dùng bash infra/rollback.sh [--check]'
state=$(git rev-parse --absolute-git-dir)/attendance-release
exec 9>"$state.lock"
flock -n 9 || die 'Đang triển khai hoặc khôi phục bản khác.'
case "$(readlink "$state" || true)" in
  "$state.a/current") slot=a ;;
  "$state.b/current") slot=b ;;
  *) die 'Chưa có bản dự phòng hoặc đã rollback. Không thay đổi ứng dụng.' ;;
esac
snapshot="$state.$slot"
[[ -s "$state" && -f "$snapshot/previous" && -s .env ]] || die 'Thiếu thông tin phiên bản hoặc .env.'
previous=$(cat "$snapshot/previous")
[[ -z "$previous" || "$previous" =~ ^[0-9a-f]{40}$ ]] || die 'Mốc phiên bản không hợp lệ.'
revision=${previous:0:7}
revision=${revision:-'bản trước lần triển khai đầu tiên'}
action='Rollback về'
source infra/release-lib.sh
# Verify every required artifact before changing any image tag or public file.
case "$(cat "$snapshot/parts")" in
  '1 0') web=1; backend=0 ;;
  '0 1') web=0; backend=1 ;;
  '1 1') web=1; backend=1 ;;
  *) die 'Danh sách thành phần cần khôi phục bị thiếu hoặc bị lỗi.' ;;
esac
if (( web )); then
  [[ -s "$snapshot/web/index.html" && -d "$snapshot/web/assets" ]] || die 'Thiếu bản web dự phòng.'
  (cd "$snapshot/web" && find . -type f -print0 | sort -z | xargs -0 sha256sum | cmp - ../web.sha256) || die 'Bản web dự phòng bị lỗi.'
  [[ $(sha256sum frontend/dist/index.html | cut -d ' ' -f1) == "$(cat "$snapshot/active-index")" ]] ||
    die 'Web đang chạy đã được đổi ngoài deploy.sh.'
fi
if (( backend )); then
  sha256sum --quiet -c "$snapshot/compose.sha256" || die 'Cấu hình Compose đã thay đổi.'
  read_images
  for name in "${services[@]}"; do
    [[ ${old_image[$name]} == "$(cat "$snapshot/$name.active")" ]] || die "Image $name đã đổi ngoài deploy.sh."
    saved=$(sudo docker image inspect -f '{{.Id}}' "attendance-rollback-$name:$slot")
    [[ -n $saved && $saved == "$(cat "$snapshot/$name.image")" ]] || die "Sai image dự phòng $name."
  done
fi
echo "Bản dự phòng • $revision | frontend=$web | API + 2 worker=$backend"
if [[ ${1:-} == --check ]]; then
  echo 'ROLLBACK READY • Chưa thay đổi ứng dụng.'
  exit 0
fi
if (( backend )); then
  pin_current_images "attendance-recovery" "latest"
  retag=1
  for name in "${services[@]}"; do
    sudo docker image tag "attendance-rollback-$name:$slot" "${image_tag[$name]}"
  done
  switched=1
  start_services --force-recreate
  for name in "${services[@]}"; do
    [[ $(sudo docker inspect -f '{{.Image}}' "attendance_$name") == "$(cat "$snapshot/$name.image")" ]] ||
      die "Container $name chưa dùng đúng image."
  done
fi
if (( web )); then publish_web "$snapshot/web"; fi
check_api
check_workers
# Consume the slot once. Empty SHA on an untracked installation forces the
# next deployment to rebuild everything. Git main remains untouched.
printf '%s\n' "$previous" > "$state.next.$$"
mv -Tf "$state.next.$$" "$state"
trap - EXIT INT TERM HUP
rm -rf -- "$stage"
echo "ROLLBACK OK • $revision"
