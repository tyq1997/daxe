<#
.SYNOPSIS
  准备 daxe 在 Windows（尤其云电脑）上的构建环境。

.DESCRIPTION
  本脚本只做「检查 + 修补」，可重复执行：
   1. 检查 Node 版本（.nvmrc 要求 22；22/24 均可，因为 better-sqlite3 13.x 用 N-API 预编译）
   2. 用 corepack 准备 pnpm（COREPACK_HOME 指到工作区，避免写 %LOCALAPPDATA% 被拒）
   3. 执行 pnpm install --frozen-lockfile
   4. 验证 better-sqlite3 能加载（使用包内自带的 prebuilds/win32-x64.node）

  不需要 Python / MSVC：better-sqlite3 13.2 起自带 N-API 预编译，
  根 package.json 的 pnpm.onlyBuiltDependencies 置空后，pnpm 不再触发 node-gyp。

.NOTES
  若确实需要从源码编译（例如更换平台或旧版本），再安装 Python 3 + VS Build Tools，
  并把 "better-sqlite3" 加回 pnpm.onlyBuiltDependencies。
#>
[CmdletBinding()]
param(
  [string]$RepoRoot = ''
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
  if ([string]::IsNullOrWhiteSpace($PSScriptRoot)) {
    $RepoRoot = (Get-Location).Path
  } else {
    $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
  }
}

function Write-Step([string]$Message) {
  Write-Host "==> $Message" -ForegroundColor Cyan
}

function Fail([string]$Message) {
  Write-Host "FAIL: $Message" -ForegroundColor Red
  exit 1
}

Write-Step "仓库：$RepoRoot"

# 1) Node 版本
$nodeVersion = (& node -v) -replace '^v', ''
$major = [int]($nodeVersion.Split('.')[0])
$nvmrc = if (Test-Path (Join-Path $RepoRoot '.nvmrc')) { (Get-Content (Join-Path $RepoRoot '.nvmrc') -Raw).Trim() } else { '' }
Write-Step "Node v$nodeVersion（.nvmrc=$nvmrc）"
if ($major -lt 22) {
  Fail "需要 Node >= 22（当前 v$nodeVersion）。可下载便携版：https://npmmirror.com/mirrors/node/v22.20.0/node-v22.20.0-win-x64.zip"
}
Write-Host "    better-sqlite3 13.x 使用 N-API 预编译，Node 22/24 均可，不需要 Python/MSVC。"

# 2) pnpm（corepack）
if (-not (Get-Command corepack -ErrorAction SilentlyContinue)) {
  Fail "未找到 corepack；请安装 Node 22+（自带 corepack）"
}
if (-not $env:COREPACK_HOME) {
  # 放在仓库外：避免 eslint（eslint .）扫到 pnpm 的 .cjs 文件
  $env:COREPACK_HOME = Join-Path (Split-Path $RepoRoot -Parent) '.corepack-cache'
}
New-Item -ItemType Directory -Force -Path $env:COREPACK_HOME | Out-Null
Write-Step "COREPACK_HOME=$env:COREPACK_HOME"
Push-Location $RepoRoot
try {
  & corepack pnpm --version | Out-Null
  if ($LASTEXITCODE -ne 0) { Fail "corepack pnpm 不可用" }

  # 3) 安装依赖
  Write-Step "pnpm install --frozen-lockfile"
  & corepack pnpm install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { Fail "pnpm install 失败（见上方输出）" }

  # 4) 验证 better-sqlite3 预编译可用
  Write-Step "验证 better-sqlite3 预编译"
  & node -e "const D=require('better-sqlite3');const db=new D(':memory:');const r=db.prepare('select 1 as x').get();if(r.x!==1){process.exit(1)};console.log('better-sqlite3 OK (prebuilt)')"
  if ($LASTEXITCODE -ne 0) {
    Fail @"
better-sqlite3 无法加载。排查顺序：
  1) Node 版本是否 >= 22（当前 v$nodeVersion）
  2) node_modules/better-sqlite3/prebuilds/win32-x64.node 是否存在
  3) 若确实需要编译：安装 Python 3 + VS Build Tools，并把 "better-sqlite3" 加回 package.json 的 pnpm.onlyBuiltDependencies
"@
  }
} finally {
  Pop-Location
}

Write-Step "环境就绪：可运行 pnpm verify"
Write-Host '回滚：把 package.json 的 pnpm.onlyBuiltDependencies 改回 ["better-sqlite3","esbuild"]，删除 node_modules 后重装。' -ForegroundColor Yellow
