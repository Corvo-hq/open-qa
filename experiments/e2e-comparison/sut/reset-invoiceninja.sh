#!/bin/bash
# Restore Invoice Ninja's database to the benchmark's baseline + seed and clear its Redis cache.
set -euo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
ENV_DIR="$HERE/.cache/benchmark/invoiceninja/environment"
PROJECT=${COMPOSE_PROJECT:-wtp-invoiceninja}
DB=$(docker compose -p "$PROJECT" ps -q mysql)
REDIS=$(docker compose -p "$PROJECT" ps -q redis)
docker exec -i "$DB" mysql -uroot -pninjaAdm1nPassword -e "DROP DATABASE IF EXISTS ninja; CREATE DATABASE ninja; GRANT ALL ON ninja.* TO 'ninja'@'%';" 2>/dev/null
docker exec -i "$DB" mysql -uninja -pninja ninja < "$ENV_DIR/baseline.sql" 2>/dev/null
docker exec -i "$DB" mysql -uninja -pninja ninja < "$ENV_DIR/seed.sql" 2>/dev/null
docker exec "$REDIS" redis-cli FLUSHALL >/dev/null
echo "invoiceninja reset"
