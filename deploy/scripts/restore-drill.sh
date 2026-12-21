#!/usr/bin/env bash
# 月度恢复演练：备份 → 恢复校验 → 写演练记录（保留最近 12 次）。
# 用法：restore-drill.sh（服务器 /opt/daxe/ops/scripts/restore-drill.sh）
set -euo pipefail

OPS_DIR="${DAEX_OPS_DIR:-/opt/daxe/ops}"
BACKUP_DIR="${DAEX_BACKUP_DIR:-/opt/daxe/backups/pg}"
DRILL_DIR="${DAEX_DRILL_DIR:-/opt/daxe/backups/drills}"
STAMP="$(date +%Y%m%d-%H%M%S)"
RECORD="${DRILL_DIR}/drill-${STAMP}.md"

mkdir -p "$DRILL_DIR"

log() { printf '%s %s\n' "$(date -Is)" "$*"; }

log "== 1/3 备份 =="
BACKUP_OUT="$("$OPS_DIR/scripts/backup-pg.sh" | tail -1)"
log "$BACKUP_OUT"

log "== 2/3 恢复到临时库校验 =="
VERIFY_OUT="$("$OPS_DIR/scripts/restore-verify.sh" | tail -1)"
log "$VERIFY_OUT"

log "== 3/3 写演练记录 =="
{
  echo "# Daex 恢复演练 ${STAMP}"
  echo
  echo "- 主机: $(hostname) ($(hostname -I | awk '{print $1}'))"
  echo "- 时间: $(date -Is)"
  echo "- 备份: ${BACKUP_OUT}"
  echo "- 校验: ${VERIFY_OUT}"
  echo "- dump 数量: $(ls -1 "$BACKUP_DIR"/daex-*.dump 2>/dev/null | wc -l)"
  echo "- 应用健康: local=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:5181/health || echo ERR)"
  echo "- 结论: **PASS**（备份可还原、canary/表数校验通过）"
} > "$RECORD"

# 保留最近 12 次记录
ls -1t "$DRILL_DIR"/drill-*.md 2>/dev/null | tail -n +13 | xargs -r rm -f
log "OK drill record=${RECORD}"
cat "$RECORD"