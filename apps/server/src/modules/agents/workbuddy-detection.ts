import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// WorkBuddy can be installed in a custom directory. Read the Windows installer
// registration instead of searching the disk or starting the desktop app.
const windowsDesktopProbe = String.raw`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$uninstall = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
foreach ($entry in (Get-ItemProperty -Path $uninstall -ErrorAction SilentlyContinue)) {
  if ($entry.DisplayName -notmatch '^WorkBuddy(?:\s+v?\d[\w.\-]*)?$') { continue }
  $candidates = @()
  if ($entry.InstallLocation) {
    $candidates += Join-Path ($entry.InstallLocation.Trim('"')) 'WorkBuddy.exe'
  }
  if ($entry.DisplayIcon -match '^\s*"?((?:[A-Za-z]:[\\/])[^"]*[\\/]WorkBuddy\.exe)"?(?:\s*,\s*-?\d+)?\s*$') {
    $candidates += $Matches[1]
  }
  foreach ($path in $candidates) {
    if (Test-Path -LiteralPath $path -PathType Leaf) {
      [pscustomobject]@{ version = [string]$entry.DisplayVersion; executable = [string]$path } | ConvertTo-Json -Compress
      exit
    }
  }
}
`;

export async function detectWorkBuddyDesktop(): Promise<{ version: string | null; executable: string } | null> {
  if (process.platform !== 'win32' || !process.env['SystemRoot']) return null;
  const powershell = join(process.env['SystemRoot'], 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const { stdout } = await execFileAsync(
      powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsDesktopProbe],
      { timeout: 5000, windowsHide: true, maxBuffer: 16_384 },
    );
    if (!stdout.trim()) return null;
    const { version, executable } = JSON.parse(stdout) as { version?: string; executable?: string };
    if (!executable) return null;
    return { version: version?.trim().slice(0, 80) || null, executable };
  } catch {
    return null;
  }
}

// The per-user CodeBuddy installer writes to this directory. The Daxe desktop
// process may still have the PATH that was inherited before installation.
export async function findInstalledCodeBuddy(): Promise<string | null> {
  const appData = process.env['LOCALAPPDATA'];
  if (process.platform !== 'win32' || !appData) return null;
  const command = join(appData, 'Programs', 'codebuddy-cli', 'codebuddy.cmd');
  return (await stat(command).catch(() => null))?.isFile() ? command : null;
}
