#!/bin/bash
# Restore BookStack's database to the benchmark's baseline + seed before every run.
set -euo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
ENV_DIR="$HERE/.cache/benchmark/bookstack/environment"
DB=$(docker compose -p "${COMPOSE_PROJECT:-wtp-bookstack}" ps -q db)
YESTERDAY=$(date -v-1d +%Y-%m-%d 2>/dev/null || date -d yesterday +%Y-%m-%d)
docker exec -i "$DB" mysql -uroot -proot -e "DROP DATABASE IF EXISTS bookstack; CREATE DATABASE bookstack; GRANT ALL ON bookstack.* TO 'admin'@'%';" 2>/dev/null
docker exec -i "$DB" mysql -uadmin -padmin bookstack < "$ENV_DIR/baseline.sql" 2>/dev/null
sed "s/YYYY-MM-DD/$YESTERDAY/g" "$ENV_DIR/seed.sql" | docker exec -i "$DB" mysql -uadmin -padmin bookstack 2>/dev/null
echo "bookstack reset ($YESTERDAY)"
