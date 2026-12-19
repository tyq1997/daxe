import { execFile, spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { safeEnv } from './native-sessions.ts';

const execute = promisify(execFile);

// WorkBuddy receives one accessibility action. No draft is typed or sent.
const openNewTask = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies Accessibility -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using Accessibility;

public static class WorkBuddyTaskAccessibility
{
    private delegate bool WindowCallback(IntPtr hwnd, IntPtr data);

    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(IntPtr hwnd, WindowCallback callback, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int capacity);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("oleacc.dll")]
    private static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint objectId, ref Guid iid,
        [MarshalAs(UnmanagedType.Interface)] out IAccessible accessible);
    [DllImport("oleacc.dll")]
    private static extern int AccessibleChildren(IAccessible parent, int start, int count,
        [Out, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 2)] object[] children, out int fetched);

    private sealed class Target
    {
        public IAccessible Accessible;
        public object Child;
    }

    public static bool OpenNewTask(IntPtr window)
    {
        var rendererWindows = new List<IntPtr>();
        EnumChildWindows(window, delegate(IntPtr hwnd, IntPtr _) {
            var name = new StringBuilder(64);
            GetClassName(hwnd, name, name.Capacity);
            if (name.ToString() == "Chrome_RenderWidgetHostHWND" && IsWindowVisible(hwnd))
                rendererWindows.Add(hwnd);
            return true;
        }, IntPtr.Zero);
        if (rendererWindows.Count != 1) return false;

        Guid iid = typeof(IAccessible).GUID;
        IAccessible root;
        const uint client = 0xFFFFFFFC;
        if (AccessibleObjectFromWindow(rendererWindows[0], client, ref iid, out root) < 0 || root == null)
            return false;

        var matches = new List<Target>();
        int remaining = 3500;
        FindTargets(root, matches, ref remaining);
        if (matches.Count != 1 || remaining <= 0) return false;
        var target = matches[0];
        target.Accessible.accDoDefaultAction(target.Child);
        return true;
    }

    private static void FindTargets(IAccessible node, List<Target> matches, ref int remaining)
    {
        if (--remaining <= 0 || matches.Count > 1) return;
        CheckTarget(node, 0, matches);
        int count = Math.Min(node.accChildCount, remaining);
        if (count <= 0) return;
        var children = new object[count];
        int fetched;
        if (AccessibleChildren(node, 0, count, children, out fetched) < 0) return;
        for (int i = 0; i < fetched && remaining > 0 && matches.Count <= 1; i++) {
            var child = children[i] as IAccessible;
            if (child != null) FindTargets(child, matches, ref remaining);
            else if (children[i] is int) {
                remaining--;
                CheckTarget(node, children[i], matches);
            }
        }
    }

    private static void CheckTarget(IAccessible accessible, object child, List<Target> matches)
    {
        try {
            var role = accessible.get_accRole(child);
            // Page tab or push button.
            if (!(role is int) || ((int)role != 0x25 && (int)role != 0x2B)) return;
            var name = accessible.get_accName(child);
            if (name != "新建任务" && name != "New Task") return;
            var state = accessible.get_accState(child);
            if (!(state is int) || ((int)state & 0x18001) != 0) return;
            if (String.IsNullOrEmpty(accessible.get_accDefaultAction(child))) return;
            matches.Add(new Target { Accessible = accessible, Child = child });
        } catch (COMException) { }
    }
}
'@
$shell = New-Object -ComObject WScript.Shell
$until = [DateTime]::UtcNow.AddSeconds(8)
do {
  $windows = @(
    foreach ($app in (Get-Process -Name WorkBuddy -ErrorAction SilentlyContinue)) {
      $handle = $app.MainWindowHandle
      if ($handle -ne [IntPtr]::Zero -and $app.Path -ieq $env:DAEX_WORKBUDDY_EXECUTABLE) {
        [pscustomobject]@{ Handle = $handle; ProcessId = $app.Id }
      }
    }
  )
  if ($windows.Count -gt 1) { break }
  if ($windows.Count -eq 1) {
    $target = $windows[0]
    [void]$shell.AppActivate($target.ProcessId)
    if ([WorkBuddyTaskAccessibility]::OpenNewTask($target.Handle)) {
      Write-Output 'opened'
      exit
    }
  }
  Start-Sleep -Milliseconds 250
} while ([DateTime]::UtcNow -lt $until)
`;

export async function launchWorkBuddyDesktopTask(executable: string): Promise<boolean> {
  const env = safeEnv({ ...process.env });
  for (const key of Object.keys(env)) {
    if (/^(?:DA(?:X|E)E_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$)/i.test(key)) delete env[key];
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, [], { cwd: dirname(executable), env,
      detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });

  const systemRoot = env['SystemRoot'];
  if (!systemRoot) return false;
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const command = Buffer.from(openNewTask, 'utf16le').toString('base64');
    const { stdout } = await execute(powershell, ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', command], {
      env: { ...env, DAEX_WORKBUDDY_EXECUTABLE: executable }, windowsHide: true, timeout: 12_000, maxBuffer: 8192,
    });
    return stdout.trim() === 'opened';
  } catch {
    return false;
  }
}
