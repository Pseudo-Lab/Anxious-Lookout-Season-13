#!/bin/sh
# 실제 API 글 흐름 화면 검증(Docker). back의 격리 fixture backend/compose.m3-integration.yml을 읽기 전용으로 사용한다.
# project anxious-s13-front-it, gateway 127.0.0.1:18100. 실제 GitHub·운영 자원이 아니다(fixture provider).
# #124: 예전 live-offline.sh(offline Codex fixture runner 세션 검증)에서 runner overlay를 빼고 글 구간만 남겼다.
#
#   sh scripts/e2e/live-posts.sh           # 빌드 → 새 fixture DB → 계정 승인 → 브라우저 → 정리
#   E2E_KEEP=1 sh scripts/e2e/live-posts.sh  # 확인용으로 컨테이너·볼륨·임시 디렉터리를 남김
set -eu

REPO=$(cd "$(dirname "$0")/../.." && pwd)
E2E_DIR="$REPO/scripts/e2e"
SHA=$(git -C "$REPO" rev-parse HEAD)
AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
PROJECT=anxious-s13-front-it
export API_RUNTIME_IMAGE=anxious-s13-front-it-api
export WEB_RUNTIME_IMAGE=anxious-s13-front-it-web
export M3_FIXTURE_IMAGE=anxious-s13-front-it-fixture
export M3_GATEWAY_PORT=18100
COMPOSE="docker compose -p $PROJECT -f $REPO/backend/compose.m3-integration.yml"
PW_VERSION=1.56.1
PW_IMAGE="mcr.microsoft.com/playwright:v$PW_VERSION-noble"
BROWSER=front-it-posts-browser-$$
SHARED=$(mktemp -d)
chmod 777 "$SHARED"
echo "== posts live sha=$SHA built=$AT shared=$SHARED"

docker build -q --target runtime -f "$REPO/backend/Dockerfile" -t "$API_RUNTIME_IMAGE" \
  --build-arg APP_GIT_SHA="$SHA" --build-arg APP_BUILT_AT="$AT" "$REPO" >/dev/null
docker build -q --target test -f "$REPO/backend/Dockerfile" -t "$M3_FIXTURE_IMAGE" \
  --build-arg APP_GIT_SHA="$SHA" --build-arg APP_BUILT_AT="$AT" "$REPO" >/dev/null
docker build -q -f "$REPO/infra/hosting/web.Dockerfile" -t "$WEB_RUNTIME_IMAGE" \
  --build-arg WEB_GIT_SHA="$SHA" --build-arg WEB_BUILT_AT="$AT" --build-arg NEXT_PUBLIC_BASE_PATH= "$REPO" >/dev/null

cleanup() {
  docker rm -f "$BROWSER" >/dev/null 2>&1 || true
  if [ "${E2E_KEEP:-0}" != 1 ]; then
    $COMPOSE down --volumes >/dev/null 2>&1 || true
    rm -f "$SHARED"/A.id "$SHARED"/A.ok
    rmdir "$SHARED" 2>/dev/null || true
  fi
}
trap cleanup EXIT

$COMPOSE down --volumes >/dev/null 2>&1 || true
$COMPOSE up -d db mock-github
# #106 0014_material_attachments(자료 첨부)까지 적용한다. backend/compose.m3-integration.yml의 migrate 기본값과 같다.
# API 이미지는 0011_ui_feedback도 받으므로, 이전 DB 상태를 시험하려면 이 값만 0011_ui_feedback으로 바꾼다.
$COMPOSE run --rm migrate python -m app.migrate --revision 0014_material_attachments
$COMPOSE up -d api web gateway
i=0
until [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$M3_GATEWAY_PORT/api/research/health" || true)" = 200 ]; do
  i=$((i + 1)); [ $i -gt 60 ] && { echo "api not ready"; $COMPOSE ps; exit 1; }
  sleep 2
done
echo "== stack ready"

docker run -d --name "$BROWSER" --network host --ipc=host -e HOME=/tmp \
  -e ORIGIN="http://127.0.0.1:$M3_GATEWAY_PORT" -e SHARED=/shared \
  -v "$E2E_DIR:/e2e:ro" -v "$SHARED:/shared" "$PW_IMAGE" sh -c "
    mkdir -p /tmp/t && cd /tmp/t && npm i --silent playwright@$PW_VERSION >/dev/null 2>&1 &&
    cp /e2e/e2e-posts-live.mjs . && node e2e-posts-live.mjs" >/dev/null

# 운영자 승인(fixture 계정만). 승인은 기존 session을 폐기하므로 브라우저가 같은 identity로 다시 로그인한다.
STATUS=0
j=0
while [ ! -s "$SHARED/A.id" ]; do
  if [ "$(docker inspect -f '{{.State.Running}}' "$BROWSER" 2>/dev/null)" != true ]; then STATUS=1; break; fi
  j=$((j + 1)); [ $j -gt 600 ] && { echo "no approval request"; STATUS=1; break; }
  sleep 1
done
if [ "$STATUS" = 0 ]; then
  ID=$(cat "$SHARED/A.id")
  case "$ID" in *[!0-9]*|'') echo "invalid fixture id"; exit 1;; esac
  $COMPOSE run --rm admin --github-id "$ID" --approved true --role editor \
    --actor fixture:front-it --reason "Verified disposable test identity (A)" >/dev/null
  touch "$SHARED/A.ok"
  echo "== approved fixture account A ($ID)"
fi

BSTATUS=$(docker wait "$BROWSER")
docker logs "$BROWSER" 2>&1
[ "$BSTATUS" = 0 ] || STATUS=$BSTATUS
echo "== exit $STATUS"
exit "$STATUS"
