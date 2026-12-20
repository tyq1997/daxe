param(
    [Parameter(Mandatory)][int]$RootPid,
    [Parameter(Mandatory)][long]$RootStartedAfter,
    [string]$KnownProcesses = '',
    [switch]$TrackedOnly
)
$ErrorActionPreference = 'Stop'

# Toolhelp can enumerate process parent IDs without WMI permissions.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class Ux08ProcessTree {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Entry {
        public uint Size, Usage, Pid;
        public IntPtr Heap;
        public uint ModuleId, Threads, ParentPid;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string Executable;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32First(SafeFileHandle snapshot, ref Entry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32Next(SafeFileHandle snapshot, ref Entry entry);

    public static Dictionary<int, int> Snapshot() {
        using (var handle = CreateToolhelp32Snapshot(2, 0)) {
            if (handle.IsInvalid) throw new Win32Exception();
            var entry = new Entry { Size = (uint)Marshal.SizeOf(typeof(Entry)) };
            if (!Process32First(handle, ref entry)) throw new Win32Exception();
            var processes = new Dictionary<int, int>();
            do { processes.Add((int)entry.Pid, (int)entry.ParentPid); }
            while (Process32Next(handle, ref entry));
            if (Marshal.GetLastWin32Error() != 18) throw new Win32Exception();
            return processes;
        }
    }
}
'@

$tree = [Ux08ProcessTree]::Snapshot()
$owned = @{}
function Get-StartTicks([int]$ProcessId) {
    try {
        (Get-Process -Id $ProcessId -ErrorAction Stop).StartTime.ToUniversalTime().Ticks
    } catch [System.ArgumentException], [System.InvalidOperationException], [System.ComponentModel.Win32Exception], [System.Management.Automation.ActionPreferenceStopException] {
        # A process can disappear while the snapshot is being checked.
        $null
    }
}
foreach ($known in ($KnownProcesses -split ',' | Where-Object { $_ })) {
    $parts = $known -split ':', 2
    $processId = [int]$parts[0]
    $knownStart = [long]$parts[1]
    if ($tree.ContainsKey($processId) -and (Get-StartTicks $processId) -eq $knownStart) {
        $owned[$processId] = $knownStart
    }
}
if (-not $TrackedOnly -and -not $owned.ContainsKey($RootPid) -and -not $KnownProcesses) {
    $rootStart = Get-StartTicks $RootPid
    $earliest = [DateTimeOffset]::FromUnixTimeMilliseconds($RootStartedAfter).UtcDateTime.Ticks
    if ($tree.ContainsKey($RootPid) -and $rootStart -ge $earliest) {
        $owned[$RootPid] = $rootStart
    }
}
do {
    $count = $owned.Count
    foreach ($entry in $tree.GetEnumerator()) {
        if (-not $owned.ContainsKey($entry.Key) -and $owned.ContainsKey($entry.Value)) {
            # A stale ParentPid can point to a recycled PID. The actual child starts after its parent.
            $childStart = Get-StartTicks $entry.Key
            if ($childStart -ge $owned[$entry.Value]) { $owned[$entry.Key] = $childStart }
        }
    }
} while ($owned.Count -gt $count)

$window = if ($owned.ContainsKey($RootPid)) { Get-Process -Id $RootPid -ErrorAction SilentlyContinue }
$ids = @($owned.Keys | Sort-Object)
[ordered]@{
    pids = $ids
    identities = @($ids | ForEach-Object { "${_}:$($owned[$_])" })
    sessionId = $(if ($window) { $window.SessionId })
    mainWindowHandle = $(if ($window) { $window.MainWindowHandle.ToInt64() })
} | ConvertTo-Json -Compress
