#!/bin/sh
# #134 H1 mock harness: run the unit tests in Docker on alpine 3.20 and 3.15 (the node's Python 3.9 line).
# usage: sh infra/hosting/issue134/harness.sh   (from anywhere; needs docker)
set -u
DIR=$(cd "$(dirname "$0")" && pwd)
rc=0
for tag in 3.20 3.15; do
  out=$(docker run --rm --network=host -v "$DIR":/w:ro -w /w -e PYTHONDONTWRITEBYTECODE=1 alpine:$tag sh -c \
    'apk add --no-cache -q python3 py3-pytest >/dev/null 2>&1 || exit 90; python3 --version; python3 -m pytest -q -p no:cacheprovider /w 2>&1 | tail -3')
  r=$?
  echo "== alpine $tag (docker rc=$r)"; echo "$out"
  echo "$out" | tail -1 | grep -Eq '^[0-9]+ passed' || rc=1
done
echo "harness rc=$rc"; exit $rc
