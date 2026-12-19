import { execFile, spawn } from 'node:child_process';

// Git uses carriage returns for progress. Keep the most recent diagnostics,
// without allowing a large checkout to exhaust execFile's stderr buffer.
export function cloneTransport(binary: string, args: string[], cwd: string,
  env: NodeJS.ProcessEnv, idleMs = 180_000, maximumMs = 30 * 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const windows = process.platform === 'win32';
    const child = spawn(binary, args, { cwd, env, windowsHide: true, detached: !windows,
      stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let timeout = '';
    const stop = (reason: string) => {
      if (timeout || child.exitCode !== null || !child.pid) return;
      timeout = reason;
      if (windows) {
        execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 10_000 }, error => { if (error) child.kill(); });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    };
    const idle = setTimeout(() => stop('克隆长时间无进展，超时'), idleMs);
    const hard = setTimeout(() => stop('克隆超过总时限，超时'), maximumMs);
    const clear = () => { clearTimeout(idle); clearTimeout(hard); };
    child.stderr.setEncoding('utf8').on('data', (data: string) => {
      stderr = (stderr + data).slice(-8192);
      if (!timeout) idle.refresh();
    });
    child.once('error', error => { clear(); reject(error); });
    child.once('close', code => {
      clear();
      if (code === 0 && !timeout) return resolve('');
      const lines = stderr.split(/[\r\n]+/).filter(Boolean);
      const diagnostic = lines.filter(line => /^(?:fatal|error|错误|致命错误)[:：]/i.test(line)).join(' · ');
      reject(Object.assign(new Error('Git clone failed'), { code, stderr: timeout || diagnostic || lines.at(-1) }));
    });
  });
}
