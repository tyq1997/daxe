#!/usr/bin/env bash
# PostgreSQL 每日备份：pg_dump 自定义格式 + sha256 + 7 天保留。
# 用法：backup-pg.sh（环境变量见 deploy/.env.example）
set -euo pipefail

CONTAINER="${DAEX_PG_CONTAINER:-daex-pg-dev}"
DB="${DAEX_PG_DB:-daex}"
USER="${DAEX_PG_USER:-daex}"
BACKUP_DIR="${DAEX_BACKUP_DIR:-/opt/daxe/backups/pg}"
RETAIN_DAYS="${DAEX_BACKUP_RETAIN_DAYS:-7}"
STAMP="$(date +%Y%m%d-%H%M%S)"
DUMP="${BACKUP_DIR}/daex-${STAMP}.dump"
LOG="${BACKUP_DIR}/backup.log"

mkdir -p "$BACKUP_DIR"

log() { printf '%s %s\n' "$(date -Is)" "$*" | tee -a "$LOG"; }

# 先写临时文件，成功后再改名，避免半截 dump 被当成有效备份
TMP="${DUMP}.partial"
if ! docker exec "$CONTAINER" pg_dump -U "$USER" -d "$DB" -Fc > "$TMP"; then
  log "FAIL pg_dump container=${CONTAINER} db=${DB}"
  rm -f "$TMP"
  exit 1
fi
mv "$TMP" "$DUMP"
sha256sum "$DUMP" > "${DUMP}.sha256"

SIZE="$(stat -c%s "$DUMP")"
if [ "$SIZE" -lt 1024 ]; then
  log "FAIL dump too small (${SIZE}B): ${DUMP}"
  exit 1
fi

# 保留 N 天（按修改时间）
DELETED="$(find "$BACKUP_DIR" -maxdepth 1 -name 'daex-*.dump*' -mtime +"${RETAIN_DAYS}" -print -delete | wc -l)"
log "OK dump=${DUMP} size=${SIZE} pruned=${DELETED} retain=${RETAIN_DAYS}d"