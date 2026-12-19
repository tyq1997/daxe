# Windows PowerShell 5.1. NSIS passes a unique scratch directory on the target volume.
param([Parameter(Mandatory=$true)][string]$Stage)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetDirectoryName($Stage)
$new = "$Stage\new"
$old = "$Stage\old"
$manifest = 'daxe.install-manifest'
$applied = [Collections.Generic.Stack[string]]::new()
$created = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)

function Read-Inventory([string]$base) {
    $files = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($line in [IO.File]::ReadLines("$base\$manifest")) {
        if ($line -notmatch '^([FD]):(.+)$') { throw "Invalid manifest: $line" }
        $name = $Matches[2].Replace('/', '\')
        if ($name -match '(^|\\)(\\|$)|[. ](\\|$)|[:*?"<>|]' -or
            $name -in @($manifest, '.daxe-installing') -or $name.StartsWith([IO.Path]::GetFileName($Stage))) {
            throw "Unsafe manifest path: $name"
        }
        if ($line.StartsWith('F:')) { [void]$files.Add($name) }
    }
    return ,$files
}

try {
    $files = Read-Inventory $new
    foreach ($name in @('daxe.exe', 'resources\app.asar', 'resources\server\dist\server.js',
                         'resources\server\node_modules\zod\package.json', 'resources\web\index.html')) {
        if (!$files.Contains($name) -or [IO.FileInfo]::new("$new\$name").Length -le 0) {
            throw "Incomplete Daxe package: $name"
        }
    }
    # electron-builder adds the elevation helper after afterPack writes the inventory.
    if ([IO.File]::Exists("$new\resources\elevate.exe")) {
        [void]$files.Add('resources\elevate.exe')
    }
    $previous = if ([IO.File]::Exists("$root\$manifest")) { Read-Inventory $root }
    $stale = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($name in $previous) {
        if (!$files.Contains($name) -and [IO.File]::Exists("$root\$name")) { [void]$stale.Add($name) }
    }

    # Check the entire payload and directory chain before changing any application file.
    $directories = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($name in @($files) + @($stale)) {
        if ($files.Contains($name) -and ![IO.File]::Exists("$new\$name")) { throw "Missing file: $name" }
        $dir = [IO.Path]::GetDirectoryName($name)
        while ($dir -and $directories.Add($dir)) {
            if ([IO.Directory]::Exists("$root\$dir") -and
                ([IO.File]::GetAttributes("$root\$dir") -band [IO.FileAttributes]::ReparsePoint)) {
                throw "Unexpected directory link: $dir"
            }
            $dir = [IO.Path]::GetDirectoryName($dir)
        }
    }
    [void][IO.Directory]::CreateDirectory($old)
    foreach ($dir in $directories) {
        [void][IO.Directory]::CreateDirectory("$old\$dir")
        [void][IO.Directory]::CreateDirectory("$root\$dir")
    }

    # Replace existing files without deleting their paths. Keep the executable last.
    [void]$files.Remove('daxe.exe')
    foreach ($name in @($files) + @($stale) + @($manifest, 'daxe.exe')) {
        $target = "$root\$name"
        if ($stale.Contains($name)) {
            [IO.File]::Move($target, "$old\$name")
        } elseif ([IO.File]::Exists($target)) {
            [IO.File]::Replace("$new\$name", $target, "$old\$name")
        } else {
            [IO.File]::Move("$new\$name", $target)
            [void]$created.Add($name)
        }
        $applied.Push($name)
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    try {
        foreach ($name in $applied) {
            $target = "$root\$name"
            if ($created.Contains($name)) {
                [IO.File]::Delete($target)
            } elseif ([IO.File]::Exists($target)) {
                [IO.File]::Replace("$old\$name", $target, "$new\$name")
            } else {
                [IO.File]::Move("$old\$name", $target)
            }
        }
    } catch {
        [Console]::Error.WriteLine("Rollback failed. Backup: $old. $_")
        exit 11
    }
    exit 10
}
exit 0
