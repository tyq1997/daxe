#!/usr/bin/env bash
# TAN-10097：DNSPod 添加 admin.daxe.online A 记录。
#
# DNS 凭据由主控提供，脚本只从环境变量读取，不落盘、不写入仓库：
#   export DNSPOD_LOGIN_TOKEN='<ID>,<Token>'   # DNSPod 控制台「API 密钥」
#   sudo -E ./deploy/scripts/dnspod-add-admin.sh
#
# 可选：DOMAIN=daxe.online SUB_DOMAIN=admin TARGET_IP=43.142.98.233 TTL=600 FORCE=1
# FORCE=1 时若已存在不同 A 值会改为目标 IP；默认拒绝覆盖并提示。
set -euo pipefail

DNSPOD_LOGIN_TOKEN=${DNSPOD_LOGIN_TOKEN:-}
DOMAIN=${DOMAIN:-daxe.online}
SUB_DOMAIN=${SUB_DOMAIN:-admin}
TARGET_IP=${TARGET_IP:-43.142.98.233}
TTL=${TTL:-600}
RECORD_LINE=${RECORD_LINE:-默认}
FORCE=${FORCE:-0}
API=${API:-https://dnsapi.cn}

[[ -n "$DNSPOD_LOGIN_TOKEN" ]] || { echo "缺少 DNSPOD_LOGIN_TOKEN（格式：ID,Token）" >&2; exit 2; }
command -v curl >/dev/null || { echo "缺少 curl" >&2; exit 2; }
command -v python3 >/dev/null || { echo "缺少 python3" >&2; exit 2; }

call() {
  local endpoint="$1"; shift
  curl -fsS -X POST "${API}/${endpoint}" \
    -d "login_token=${DNSPOD_LOGIN_TOKEN}" \
    -d "format=json" \
    -d "lang=cn" \
    "$@"
}

json_field() {
  python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("status",{}).get("code",""), d.get("status",{}).get("message",""))'
}

log() { printf '[dnspod] %s\n' "$*"; }

DOMAIN_ID=$(call Domain.Info -d "domain=${DOMAIN}" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("domain",{}).get("id",""))')
[[ -n "$DOMAIN_ID" ]] || { echo "无法获取 domain id" >&2; exit 1; }

log "查询 ${SUB_DOMAIN}.${DOMAIN} 现有记录"
LIST=$(call Record.List -d "domain_id=${DOMAIN_ID}" -d "sub_domain=${SUB_DOMAIN}" -d "record_type=A")
read -r STATUS MESSAGE <<<"$(printf '%s' "$LIST" | json_field)"
[[ "$STATUS" == "1" ]] || { echo "DNSPod 查询失败：${STATUS} ${MESSAGE}" >&2; exit 1; }

EXISTING=$(printf '%s' "$LIST" | python3 -c '
import json,sys
d=json.load(sys.stdin)
for r in d.get("records", []):
    if r.get("type") == "A":
        print(r.get("id",""), r.get("value",""), r.get("line",""), r.get("ttl",""))
        break
')
if [[ -n "$EXISTING" ]]; then
  read -r RECORD_ID VALUE LINE RECORD_TTL <<<"$EXISTING"
  if [[ "$VALUE" == "$TARGET_IP" ]]; then
    log "已存在：${SUB_DOMAIN}.${DOMAIN} A ${VALUE}（id=${RECORD_ID}），无需变更"
    exit 0
  fi
  if [[ "$FORCE" != "1" ]]; then
    echo "已存在不同记录：${SUB_DOMAIN}.${DOMAIN} A ${VALUE}（id=${RECORD_ID}）；如需改为 ${TARGET_IP}，请设 FORCE=1" >&2
    exit 1
  fi
  log "更新记录 ${RECORD_ID}: ${VALUE} -> ${TARGET_IP}"
  RESULT=$(call Record.Modify -d "domain_id=${DOMAIN_ID}" -d "record_id=${RECORD_ID}" -d "sub_domain=${SUB_DOMAIN}" \
    -d "record_type=A" -d "record_line=${RECORD_LINE}" -d "value=${TARGET_IP}" -d "ttl=${TTL}")
else
  log "创建 A 记录 ${SUB_DOMAIN}.${DOMAIN} -> ${TARGET_IP}"
  RESULT=$(call Record.Create -d "domain_id=${DOMAIN_ID}" -d "sub_domain=${SUB_DOMAIN}" \
    -d "record_type=A" -d "record_line=${RECORD_LINE}" -d "value=${TARGET_IP}" -d "ttl=${TTL}")
fi

read -r STATUS MESSAGE <<<"$(printf '%s' "$RESULT" | json_field)"
[[ "$STATUS" == "1" ]] || { echo "DNSPod 写入失败：${STATUS} ${MESSAGE}" >&2; exit 1; }
log "完成：${SUB_DOMAIN}.${DOMAIN} -> ${TARGET_IP}（TTL ${TTL}，线路 ${RECORD_LINE}）"
log "生效后用 dig +short ${SUB_DOMAIN}.${DOMAIN} @8.8.8.8 验证，再运行 setup-admin-subdomain.sh"