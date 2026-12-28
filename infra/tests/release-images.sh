#!/usr/bin/env bash
# Exercise the release scripts in an isolated Git repository, with no Docker daemon.
set -Eeuo pipefail
src=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp" PATH="$tmp/bin:$PATH"
export GIT_CONFIG_NOSYSTEM=1
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
mkdir -p "$tmp"/{bin,app/infra,app/frontend/dist/assets,images,containers}
cd "$tmp/app"
cp "$src"/*.sh infra/
echo '{}' >docker-compose.prod.yml
echo TEST=1 >.env
echo index > frontend/dist/index.html
echo asset > frontend/dist/assets/app.js
git init -q -b main
git add infra docker-compose.prod.yml
git -c user.name=test -c user.email=test@example.com commit -qm initial
git remote add origin .
cat > "$tmp/bin/sleep" <<'SH'
#!/bin/bash
exit 0
SH
cat > "$tmp/bin/sudo" <<'SH'
#!/bin/bash
set -eu
if [[ $1 == install || $1 == mv ]]; then
  [[ ${!#} == "$HOME/app/frontend/dist/"* ]] || exit 91
  exec "$@"
fi
[[ $1 == docker ]] || exit 91
shift
images="$HOME/images"
containers="$HOME/containers"
names=(api worker_spoof worker_scheduler)
echo "$*" >> "$HOME/log"
case "$1 $2" in
  "inspect -f")
    name=${4#attendance_}
    case $3 in
      '{{.Image}}') cat "$containers/$name" ;;
      '{{.Config.Image}}') echo "app-$name" ;;
      '{{.State.Status}}') echo running ;;
      *) exit 92 ;;
    esac ;;
  "image inspect") cat "$images/$5" ;;
  "image tag")
    if [[ $4 == "${FAIL_PIN:-}" ]]; then exit 93; fi
    if [[ $3 == sha256:* ]]; then
      # Replacing the last reference makes an untagged image disappear.
      if ! grep -Fxq "$3" "$images"/*; then echo "No such image: $3" >&2; exit 1; fi
      echo "$3" >"$images/$4"
    else
      cp "$images/$3" "$images/$4"
    fi ;;
  "compose -f")
    case $4 in
      config) : ;;
      build)
        for n in "${names[@]}"; do
          echo "sha256:$VERSION-$n" >"$images/app-$n"
          if [[ ${FAIL_BUILD:-} == "$n" ]]; then exit 94; fi
        done ;;
      up)
        for n in "${@:5}"; do
          case $n in api|worker_spoof|worker_scheduler) cp "$images/app-$n" "$containers/$n" ;; esac
        done ;;
      *) exit 95 ;;
    esac ;;
  "run --rm")
    for v in "$@"; do
      if [[ $v == *:/out ]]; then
        cp -R frontend/dist/. "${v%:/out}/"
        if [[ -e frontend/src/version ]]; then
          cp frontend/src/version "${v%:/out}/index.html"
        fi
        exit 0
      fi
    done
    exit 96 ;;
  "exec attendance_caddy") cat "frontend/dist/${4#/srv/frontend/}" ;;
  "exec attendance_api")
    if [[ -e $HOME/fail_once ]]; then rm "$HOME/fail_once"; exit 97; fi ;;
  *) echo "Unexpected Docker invocation $*" >&2; exit 98 ;;
esac
SH
chmod +x "$tmp/bin/"*
for n in api worker_spoof worker_scheduler; do
  echo "sha256:old-$n" >"$tmp/images/app-$n"
  cp "$tmp/images/app-$n" "$tmp/containers/$n"
done
assert_live() {
  local n
  for n in api worker_spoof worker_scheduler; do
    grep -Fxq "sha256:$1-$n" "$tmp/containers/$n"
    cmp "$tmp/images/app-$n" "$tmp/containers/$n"
  done
}
expect_failure() {
  if "$@" >"$tmp/result" 2>&1; then echo 'Expected failure' >&2; exit 1; fi
}
export VERSION=new
expect_failure env FAIL_PIN=attendance-rollback-worker_spoof:a bash infra/deploy.sh
! grep -qE 'yml (build|up) ' "$tmp/log" || exit 1
assert_live old
expect_failure env FAIL_BUILD=worker_spoof bash infra/deploy.sh
assert_live old
bash infra/deploy.sh
assert_live new
bash infra/rollback.sh --check
slot=$(readlink .git/attendance-release)
touch "$tmp/fail_once"
expect_failure env VERSION=bad bash infra/deploy.sh --full
assert_live new
[[ $(readlink .git/attendance-release) == "$slot" ]]
bash infra/rollback.sh --check
touch "$tmp/fail_once"
expect_failure bash infra/rollback.sh
assert_live new
bash infra/rollback.sh
assert_live old
echo "PASS: preflight, partial build, deploy, failed health check, preserved slot, rollback recovery"

# Make actual upstream commits. The EC2 command must fetch them by itself,
# preserve local files, and only rebuild what changed since the last success.
git clone -q . "$tmp/upstream"
git remote set-url origin "$tmp/upstream"
mkdir -p "$tmp/upstream/frontend/src" "$tmp/upstream/backend/app" backend/weights
echo weight > backend/weights/demo.onnx
advance() {
  git -C "$tmp/upstream" add -A
  git -C "$tmp/upstream" -c user.name=test -c user.email=test@example.com commit -qm "$1"
}
deploy_and_check() {
  local web=$1 backend=$2
  : > "$tmp/log"
  (cd "$HOME" && bash "$HOME/app/infra/deploy.sh") > "$tmp/deploy.log"
  grep -q "^DEPLOY OK " "$tmp/deploy.log"
  [[ $(cat .git/attendance-release) == "$(git -C "$tmp/upstream" rev-parse HEAD)" ]]
  [[ $(grep -c '^run --rm' "$tmp/log") == "$web" ]]
  [[ $(grep -c '^compose .* build ' "$tmp/log") == "$backend" ]]
  grep -qx weight backend/weights/demo.onnx
  grep -qx TEST=1 .env
}
# A commit that changes the deploy script must re-exec once and rebuild both.
echo '# new deployment script' >> "$tmp/upstream/infra/deploy.sh"
advance bootstrap
deploy_and_check 1 1
assert_live new
echo web-v2 > "$tmp/upstream/frontend/src/version"
advance frontend
deploy_and_check 1 0
assert_live new
grep -qx web-v2 frontend/dist/index.html
bash infra/rollback.sh --check
export VERSION=backend-v2
echo v2 > "$tmp/upstream/backend/app/version"
advance backend
deploy_and_check 0 1
assert_live backend-v2
grep -qx web-v2 frontend/dist/index.html
export VERSION=backend-v3
echo web-v3 > "$tmp/upstream/frontend/src/version"
echo v3 > "$tmp/upstream/backend/app/version"
advance both
deploy_and_check 1 1
assert_live backend-v3
grep -qx web-v3 frontend/dist/index.html
deploy_and_check 0 0
bash infra/rollback.sh --check
bash infra/rollback.sh
assert_live backend-v2
grep -qx web-v2 frontend/dist/index.html
echo "PASS: script update, frontend, backend, both, no-op, rollback and local weights"
