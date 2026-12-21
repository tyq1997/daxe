#!/usr/bin/env bash
# TAN-10097：在 43.142.98.233 上安装 admin.daxe.online vhost 并申请/安装证书。
#
# 前置：DNSPod A 记录 admin -> 43.142.98.233 已生效（DNS 凭据由主控补）。
# 不发布 0.2.0、不改 www.daxe.online 的 vhost/静态目录；只新增 admin 子域配置。
#
# 用法：
#   sudo ADMIN_ROOT=/opt/daxe/site ACME_EMAIL=admin@daxe.online \
#     ./deploy/scripts/setup-admin-subdomain.sh
#
# 可选环境变量：
#   DOMAIN=admin.daxe.online
#   TARGET_IP=43.142.98.233
#   ADMIN_ROOT=/opt/daxe/site         管理后台静态目录（含 index.html）
#   CERT_FULLCHAIN=/path/fullchain.pem  已有证书（腾讯云）时指定，跳过 certbot
#   CERT_KEY=/path/privkey.key
#   SKIP_DNS_CHECK=1                  仅本机无法解析时使用（不建议）
#   CHECK_ONLY=1                      只做线上验收，不改配置
set -euo pipefail

DOMAIN=${DOMAIN:-admin.daxe.online}
TARGET_IP=${TARGET_IP:-43.142.98.233}
ADMIN_ROOT=${ADMIN_ROOT:-/opt/daxe/site}
ACME_EMAIL=${ACME_EMAIL:-admin@daxe.online}
SKIP_DNS_CHECK=${SKIP_DNS_CHECK:-0}
CHECK_ONLY=${CHECK_ONLY:-0}
WEBROOT=${WEBROOT:-/var/www/certbot}
TEMPLATE=${TEMPLATE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/nginx/admin.daxe.online.conf}
VHOST_NAME=${VHOST_NAME:-admin-daxe}
STAMP=$(date +%Y%m%d-%H%M%S)

log() { printf '[admin-subdomain] %s\n' "$*"; }
fail() { printf '[admin-subdomain] ERROR: %s\n' "$*" >&2; exit 1; }

CERT_FULLCHAIN=${CERT_FULLCHAIN:-/etc/letsencrypt/live/${DOMAIN}/fullchain.pem}
CERT_KEY=${CERT_KEY:-/etc/letsencrypt/live/${DOMAIN}/privkey.pem}

render_vhost() {
  local target="$1"
  sed \
    -e "s#__ADMIN_ROOT__#${ADMIN_ROOT}#g" \
    -e "s#__CERT_FULLCHAIN__#${CERT_FULLCHAIN}#g" \
    -e "s#__CERT_KEY__#${CERT_KEY}#g" \
    "$TEMPLATE" > "$target"
}

verify_local() {
  log "验收：/health"
  curl -fsS --resolve "${DOMAIN}:443:127.0.0.1" "https://${DOMAIN}/health" | head -c 200
  echo
  log "验收：/ 应 302 到 /#/admin/users"
  local root_headers
  root_headers=$(curl -sS -o /dev/null -D - --resolve "${DOMAIN}:443:127.0.0.1" "https://${DOMAIN}/")
  echo "$root_headers" | grep -E "^(HTTP/|location:)" || true
  echo "$root_headers" | grep -qi '^location: /#/admin/users' || fail "根路径未跳转到 /#/admin/users"

  log "验收：未登录访问 /api/admin/users 应 401"
  local code
  code=$(curl -sS -o /dev/null -w '%{http_code}' --resolve "${DOMAIN}:443:127.0.0.1" "https://${DOMAIN}/api/admin/users")
  [[ "$code" == "401" ]] || fail "/api/admin/users 期望 401，实际 ${code}"

  log "验收：证书 SAN 包含 ${DOMAIN}"
  openssl s_client -connect 127.0.0.1:443 -servername "${DOMAIN}" </dev/null 2>/dev/null \
    | openssl x509 -noout -text 2>/dev/null | tr ',' '\n' | grep -q "DNS:${DOMAIN}" \
    || fail "证书 SAN 不含 ${DOMAIN}"
  log "本机验收通过"
}

check_dns() {
  [[ "$SKIP_DNS_CHECK" == "1" ]] && { log "跳过 DNS 检查（SKIP_DNS_CHECK=1）"; return; }
  local resolved
  resolved=$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1; exit}' || true)
  if [[ -z "$resolved" ]]; then
    fail "DNS 未解析：${DOMAIN}。请主控在 DNSPod 添加 A 记录 -> ${TARGET_IP}（可用 deploy/scripts/dnspod-add-admin.sh）"
  fi
  [[ "$resolved" == "$TARGET_IP" ]] || fail "DNS 指向 ${resolved}，期望 ${TARGET_IP}"
  log "DNS 检查通过：${DOMAIN} -> ${resolved}"
}

if [[ "$CHECK_ONLY" == "1" ]]; then
  verify_local
  exit 0
fi

[[ "$(id -u)" == "0" ]] || fail "请用 root 运行"
[[ -f "$TEMPLATE" ]] || fail "缺少模板：${TEMPLATE}"
[[ -f "${ADMIN_ROOT}/index.html" ]] || fail "ADMIN_ROOT 缺少 index.html：${ADMIN_ROOT}（请先部署包含 TAN-10097 的前端）"

check_dns
mkdir -p "$WEBROOT"

# 1) 先装 80-only 引导块（HTTP-01 用），保留旧配置备份
BOOTSTRAP="/etc/nginx/sites-available/${VHOST_NAME}.bootstrap"
cat > "$BOOTSTRAP" <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name ${DOMAIN};
    location /.well-known/acme-challenge/ { root ${WEBROOT}; }
    location / { return 301 https://${DOMAIN}\$request_uri; }
}
EOF
ln -sf "$BOOTSTRAP" "/etc/nginx/sites-enabled/${VHOST_NAME}"
nginx -t
systemctl reload nginx

# 2) 证书：已有证书（如腾讯云 SAN 证书）则直接用；否则 certbot webroot 申请
if [[ ! -s "$CERT_FULLCHAIN" || ! -s "$CERT_KEY" ]]; then
  command -v certbot >/dev/null || fail "缺少 certbot，且未提供 CERT_FULLCHAIN/CERT_KEY"
  log "签发 Let's Encrypt 证书（SAN 含 ${DOMAIN}）"
  certbot certonly --webroot -w "$WEBROOT" -d "$DOMAIN" \
    --non-interactive --agree-tos -m "$ACME_EMAIL" --keep-until-expiring
else
  log "使用已有证书：${CERT_FULLCHAIN}"
fi
[[ -s "$CERT_FULLCHAIN" && -s "$CERT_KEY" ]] || fail "证书文件不存在：${CERT_FULLCHAIN} / ${CERT_KEY}"

# 3) 安装正式 vhost（80 + 443），备份旧文件
TARGET_VHOST="/etc/nginx/sites-available/${VHOST_NAME}"
if [[ -f "$TARGET_VHOST" ]]; then
  cp -a "$TARGET_VHOST" "${TARGET_VHOST}.bak-${STAMP}"
  log "已备份旧 vhost -> ${TARGET_VHOST}.bak-${STAMP}"
fi
render_vhost "$TARGET_VHOST"
ln -sf "$TARGET_VHOST" "/etc/nginx/sites-enabled/${VHOST_NAME}"
nginx -t
systemctl reload nginx

verify_local
log "完成。回滚：rm -f /etc/nginx/sites-enabled/${VHOST_NAME} && nginx -t && systemctl reload nginx（旧文件备份后缀 .bak-${STAMP}）"