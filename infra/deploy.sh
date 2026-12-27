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

action='Triển khai'
source infra/release-lib.sh
# Finish both builds before changing the running services.
if (( fe )); then build_web "$stage"; fi
if (( be )); then
  read_images
  retag=1
  "${dc[@]}" build "${services[@]}"
  switched=1
  start_services
else
  check_api
  check_workers
fi
# Prepare a snapshot outside the active slot. A failed deploy must never
# discard the last usable rollback, including after a manual git pull.
slot=a
if [[ $(readlink "$state" || true) == "$state.a/current" ]]; then slot=b; fi
snapshot="$state.$slot"
changed=0
if (( be )); then
  for name in "${services[@]}"; do
    current=$(sudo docker inspect -f '{{.Image}}' "attendance_$name")
    if [[ $current != "${old_image[$name]}" ]]; then changed=1; fi
  done
fi
web_diff=0
if (( fe )); then
  while IFS= read -r -d '' file; do
    if ! cmp -s "$file" "frontend/dist/${file#"$stage/"}"; then web_diff=1; break; fi
  done < <(find "$stage" -type f -print0)
fi
if (( web_diff || changed )); then
  rm -rf -- "$snapshot"
  mkdir -m 700 "$snapshot"
  printf '%s %s\n' "$web_diff" "$changed" > "$snapshot/parts"
  printf '%s\n' "$previous" > "$snapshot/previous"
  printf '%s\n' "$target" > "$snapshot/current"
  if (( changed )); then
    sha256sum docker-compose.prod.yml > "$snapshot/compose.sha256"
    for name in "${services[@]}"; do
      # Keep the original images tagged even after Compose replaces :latest.
      sudo docker image tag "${old_image[$name]}" "attendance-rollback-$name:$slot"
      printf '%s\n' "${old_image[$name]}" > "$snapshot/$name.image"
      sudo docker inspect -f '{{.Image}}' "attendance_$name" > "$snapshot/$name.active"
    done
  fi
  if (( web_diff )); then
    mkdir "$snapshot/web"
    cp -R frontend/dist/. "$snapshot/web/"
    (cd "$snapshot/web" && find . -type f -print0 | sort -z | xargs -0 sha256sum) > "$snapshot/web.sha256"
    sha256sum "$stage/index.html" | cut -d ' ' -f1 > "$snapshot/active-index"
  fi
fi
if (( fe )); then publish_web "$stage"; fi
check_api
check_workers
[[ $(git rev-parse HEAD) == "$target" ]] || die 'HEAD đã đổi trong lúc triển khai.'
# Keep the legacy single-SHA interface. One atomic rename selects both
# the successful commit and its rollback slot. No-op runs preserve the slot.
if (( web_diff || changed )); then
  ln -s "$snapshot/current" "$state.next.$$"
  mv -Tf "$state.next.$$" "$state"
else
  printf '%s\n' "$target" > "$state.next.$$"
  mv -Tf "$state.next.$$" "$(readlink -f "$state")"
fi
trap - EXIT INT TERM HUP
rm -rf -- "$stage"
if [[ -L "$state" ]]; then echo 'Đã có bản dự phòng cho rollback.sh'; fi
echo "DEPLOY OK $revision"
