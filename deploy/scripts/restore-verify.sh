#!/usr/bin/env bash
# PostgreSQL 恢复校验：取最新 dump → 还原到临时库 → 校验 canary 行 → 删除临时库。
set -euo pipefail

CONTAINER="${DAEX_PG_CONTAINER:-daex-pg-dev}"
USER="${DAEX_PG_USER:-daex}"
BACKUP_DIR="${DAEX_BACKUP_DIR:-/opt/daxe/backups/pg}"
VERIFY_DB="${DAEX_VERIFY_DB:-daex_restore_verify}"
LOG="${BACKUP_DIR}/restore-verify.log"

log() { printf '%s %s\n' "$(date -Is)" "$*" | tee -a "$LOG"; }

LATEST="$(ls -1t "$BACKUP_DIR"/daex-*.dump 2>/dev/null | head -1 || true)"
if [ -z "${LATEST:-}" ]; then
  log "FAIL no dump found in ${BACKUP_DIR}"
  exit 1
fi

if [ -f "${LATEST}.sha256" ]; then
  if ! (cd "$(dirname "$LATEST")" && sha256sum -c "$(basename "${LATEST}.sha256")" >/dev/null); then
    log "FAIL sha256 mismatch: ${LATEST}"
    exit 1
  fi
fi

# custom 格式必须能 --list
if ! docker exec -i "$CONTAINER" pg_restore --list < "$LATEST" >/dev/null; then
  log "FAIL pg_restore --list 无法解析: ${LATEST}"
  exit 1
fi

docker exec "$CONTAINER" psql -U "$USER" -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS ${VERIFY_DB}" >/dev/null
docker exec "$CONTAINER" psql -U "$USER" -d postgres -v ON_ERROR_STOP=1 \
  -c "CREATE DATABASE ${VERIFY_DB}" >/dev/null

if ! docker exec -i "$CONTAINER" pg_restore -U "$USER" -d "$VERIFY_DB" --no-owner < "$LATEST" \
  >/dev/null 2>"${BACKUP_DIR}/restore.err"; then
  log "FAIL pg_restore 到 ${VERIFY_DB} 失败（见 restore.err）"
  docker exec "$CONTAINER" psql -U "$USER" -d postgres -c "DROP DATABASE IF EXISTS ${VERIFY_DB}" >/dev/null || true
  exit 1
fi

# canary 表由部署方创建（见 README「备份演练」）；没有 canary 时退化为表数量检查
CANARY="$(docker exec "$CONTAINER" psql -U "$USER" -d "$VERIFY_DB" -tAc \
  "select count(*) from daxe_backup_canary" 2>/dev/null || echo "0")"
TABLES="$(docker exec "$CONTAINER" psql -U "$USER" -d "$VERIFY_DB" -tAc \
  "select count(*) from information_schema.tables where table_schema='public'")"

docker exec "$CONTAINER" psql -U "$USER" -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS ${VERIFY_DB}" >/dev/null

if [ "${CANARY:-0}" -lt 1 ] && [ "${TABLES:-0}" -lt 1 ]; then
  log "FAIL 恢复库为空：canary=${CANARY} tables=${TABLES}（dump=${LATEST}）"
  exit 1
fi

log "OK restore-verify dump=${LATEST} canary=${CANARY} tables=${TABLES}"