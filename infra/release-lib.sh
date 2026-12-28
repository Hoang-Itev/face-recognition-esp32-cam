# Shared runtime checks and failure recovery. Source only after acquiring the release lock.
source "$(dirname "${BASH_SOURCE[0]}")/deploy-frontend.sh"
dc=(sudo docker compose -f docker-compose.prod.yml)
services=(api worker_spoof worker_scheduler)
workers=(worker_spoof worker_scheduler)
declare -A old_image image_tag pin_tag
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

read_images() {
  local name
  for name in "${services[@]}"; do
    old_image[$name]=$(sudo docker inspect -f '{{.Image}}' "attendance_$name")
    image_tag[$name]=$(sudo docker inspect -f '{{.Config.Image}}' "attendance_$name")
    [[ -n ${old_image[$name]} && -n ${image_tag[$name]} ]] || die "Thiếu image $name"
  done
}

verify_pin() {
  local name=$1 saved
  saved=$(sudo docker image inspect -f '{{.Id}}' "${pin_tag[$name]}") || return 1
  [[ $saved == "${old_image[$name]}" ]] || {
    echo "Sai image dự phòng của $name." >&2
    return 1
  }
}

pin_current_images() {
  local prefix=$1 slot=$2 name source id
  for name in "${services[@]}"; do
    pin_tag[$name]="$prefix-$name:$slot"
    # A manually built :latest may differ from the running container.
    source=${image_tag[$name]}
    if ! id=$(sudo docker image inspect -f '{{.Id}}' "$source" 2>/dev/null) ||
       [[ $id != "${old_image[$name]}" ]]; then
      source=${old_image[$name]}
    fi
    sudo docker image tag "$source" "${pin_tag[$name]}" ||
      die "Không giữ được image $name. Dừng trước khi thay đổi dịch vụ."
    verify_pin "$name" || die "Không xác minh được bản dự phòng $name."
  done
}

stage=$(mktemp -d)
retag=0
switched=0
cleanup() {
  local rc=$? name failed=0 tag_failed=0
  trap - EXIT INT TERM HUP
  set +e
  if (( rc != 0 )); then
    echo "$action $revision chưa thành công." >&2
    if (( web_changed )); then restore_web || failed=1; fi
    if (( retag )); then
      for name in "${services[@]}"; do
        verify_pin "$name" || tag_failed=1
      done
      if (( !tag_failed )); then
        for name in "${services[@]}"; do
          sudo docker image tag "${pin_tag[$name]}" "${image_tag[$name]}" || tag_failed=1
        done
      fi
      if (( tag_failed )); then failed=1; fi
      if (( switched && !tag_failed )); then
        echo 'Đang khởi động lại API và worker bằng các image cũ.'
        start_services --force-recreate || failed=1
      fi
    fi
    if (( failed )); then
      echo 'CẢNH BÁO • Khôi phục chưa hoàn tất. Kiểm tra sudo docker ps -a và các image dự phòng trước khi triển khai lại.' >&2
    elif (( switched || web_changed )); then
      echo 'Đã khôi phục bản ứng dụng chạy trước thao tác này.'
    fi
  fi
  rm -rf -- "$stage"
  rm -f -- "$state.next.$$"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
"${dc[@]}" config --quiet
