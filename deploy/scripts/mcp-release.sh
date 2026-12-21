#!/usr/bin/env bash
# TAN-11001：预发布切换、远程 MCP 开关与回滚。默认不执行，需显式传入命令。
set -euo pipefail

ROOT="${DAEX_OPS_ROOT:-/opt/daxe}"
RELEASES="$ROOT/releases"
CURRENT="$ROOT/current"
PREVIOUS="$ROOT/previous"
MCP_ENV="$ROOT/mcp.env"
HEALTH_URL="${DAEX_HEALTH_URL:-https://www.daxe.online/ready}"
SYSTEMCTL="${DAEX_SYSTEMCTL:-systemctl}"

usage() {
  echo "usage: $0 deploy <release-id> | rollback [release-id] | enable | disable | status" >&2
  exit 2
}

restart_and_wait() {
  "$SYSTEMCTL" restart daxe
  for _ in $(seq 1 30); do
    if curl --fail --silent --show-error --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "health check failed: $HEALTH_URL" >&2
  return 1
}

switch_release() {
  local target="$1"
  [[ -d "$RELEASES/$target" ]] || { echo "release not found: $target" >&2; return 1; }
  [[ -d "$RELEASES/$target/apps/server/dist" ]] || { echo "release build missing: $target" >&2; return 1; }
  mkdir -p "$ROOT"
  if [[ -L "$CURRENT" ]]; then
    readlink "$CURRENT" > "$PREVIOUS"
  fi
  ln -s "$RELEASES/$target" "$CURRENT.next"
  mv -Tf "$CURRENT.next" "$CURRENT"
}

rollback() {
  local target="${1:-}"
  if [[ -z "$target" ]]; then
    [[ -f "$PREVIOUS" ]] || { echo "no previous release recorded" >&2; return 1; }
    target="$(basename "$(cat "$PREVIOUS")")"
  fi
  local failed_target=""
  if [[ -L "$CURRENT" ]]; then failed_target="$(readlink "$CURRENT")"; fi
  switch_release "$target"
  if [[ -n "$failed_target" ]]; then printf '%s\n' "$failed_target" > "$PREVIOUS"; fi
  restart_and_wait
  echo "rolled back to $target"
}

set_remote_enabled() {
  local enabled="$1"
  mkdir -p "$ROOT"
  touch "$MCP_ENV"
  chmod 600 "$MCP_ENV"
  local tmp="$MCP_ENV.$$.tmp"
  awk '!/^DAEX_MCP_REMOTE_ENABLED=/' "$MCP_ENV" > "$tmp"
  printf 'DAEX_MCP_REMOTE_ENABLED=%s\n' "$enabled" >> "$tmp"
  mv "$tmp" "$MCP_ENV"
  restart_and_wait
  echo "remote MCP enabled=$enabled"
}

[[ $# -ge 1 ]] || usage
case "$1" in
  deploy)
    [[ $# -eq 2 ]] || usage
    switch_release "$2"
    if ! restart_and_wait; then
      echo "deploy failed; rolling back" >&2
      rollback
      exit 1
    fi
    echo "deployed $2; remote MCP switch unchanged"
    ;;
  rollback)
    [[ $# -le 2 ]] || usage
    rollback "${2:-}"
    ;;
  enable|disable)
    [[ $# -eq 1 ]] || usage
    if [[ "$1" == enable ]]; then set_remote_enabled 1; else set_remote_enabled 0; fi
    ;;
  status)
    [[ $# -eq 1 ]] || usage
    echo "current=$(readlink "$CURRENT" 2>/dev/null || echo missing)"
    echo "previous=$(cat "$PREVIOUS" 2>/dev/null || echo missing)"
    grep '^DAEX_MCP_REMOTE_ENABLED=' "$MCP_ENV" 2>/dev/null || echo "DAEX_MCP_REMOTE_ENABLED=0 (default)"
    ;;
  *) usage ;;
esac
