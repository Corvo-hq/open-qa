#!/bin/bash
# Start one lane of an app: sut/up.sh <bookstack|invoiceninja> <lane>
# Lane n uses proxy 8<a>0n, app 18<a>0n, db 13<a>0n where a=1 for bookstack and 2 for invoiceninja.
set -euo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
APP=$1 LANE=$2
case $APP in bookstack) A=1 ;; invoiceninja) A=2 ;; *) echo "unknown app $APP" >&2; exit 1 ;; esac
export PROXY_PORT=8${A}0${LANE} APP_PORT=18${A}0${LANE} DB_PORT=13${A}0${LANE} setup_fn_default=
docker compose -p "wtp-$APP-$LANE" \
  -f "$HERE/.cache/benchmark/$APP/environment/docker-compose.yaml" \
  -f "$HERE/sut/$APP/compose.override.yaml" up -d --build --wait
