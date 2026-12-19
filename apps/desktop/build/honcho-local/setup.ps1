$ErrorActionPreference = 'Stop'
$wsl = Join-Path $env:SystemRoot 'System32/wsl.exe'
if (!(Test-Path -LiteralPath $wsl)) { exit 2 }

$distros = @(& $wsl --list --quiet 2>$null | ForEach-Object { ($_ -replace '\x00', '').Trim() } | Where-Object { $_ -and $_ -notin @('docker-desktop', 'docker-desktop-data') })
$distro = $null
if ('Ubuntu-24.04' -in $distros) {
    $distro = 'Ubuntu-24.04'
} elseif ('Ubuntu' -in $distros) {
    $distro = 'Ubuntu'
} else {
    $distro = $distros | Where-Object { $_ -match '^ubuntu' } | Select-Object -First 1
}
if (!$distro) {
  # Ensure WSL2 is default before installing Ubuntu; fallback to --web-download if Store fails.
  try { & $wsl --set-default-version 2 2>$null } catch {}
  $installer = Start-Process -FilePath $wsl -ArgumentList @('--install', '--distribution', 'Ubuntu-24.04', '--no-launch') -Verb RunAs -Wait -PassThru
  if ($installer.ExitCode -eq 3010) { exit 3010 }
  if ($installer.ExitCode -ne 0) {
    $installer = Start-Process -FilePath $wsl -ArgumentList @('--install', '--distribution', 'Ubuntu-24.04', '--no-launch', '--web-download') -Verb RunAs -Wait -PassThru
  }
  if ($installer.ExitCode -eq 3010) { exit 3010 }
  if ($installer.ExitCode -ne 0) { exit $installer.ExitCode }
  $distro = 'Ubuntu-24.04'
}
$bootstrap = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'bootstrap.sh') -Raw) -replace "`r`n", "`n"
$bootstrap | & $wsl -d $distro -u root --exec bash -c 'install -d -m 755 /opt/daxe-honcho && cat > /opt/daxe-honcho/bootstrap.sh && chmod 700 /opt/daxe-honcho/bootstrap.sh && exec bash /opt/daxe-honcho/bootstrap.sh provision'
exit $LASTEXITCODE
