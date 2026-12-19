import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const managedHeader = '# Daxe-managed local Codex MCP\n';

async function replacePrivateFile(path: string, body: string): Promise<void> {
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, path);
        return;
      } catch (error) {
        // Windows may briefly deny replacement while the bridge reads it.
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || attempt >= 12) throw error;
        await delay(50 + 10 * attempt);
      }
    }
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export async function prepareManagedCodexMcp(profile: string, electron: string, bridge: string) {
  const workspace = join(profile, 'data', 'agent-chat');
  const config = join(workspace, '.codex', 'config.toml');
  const previous = await readFile(config, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (previous !== undefined && !previous.startsWith(managedHeader)) return;

  const connection = join(profile, 'connections', 'codex-local.json');
  await mkdir(dirname(config), { recursive: true });
  await mkdir(dirname(connection), { recursive: true, mode: 0o700 });
  const toml = managedHeader + [
    '[mcp_servers.daxe_local]',
    `command = ${JSON.stringify(electron)}`,
    `args = ${JSON.stringify([bridge, connection])}`,
    'env = { ELECTRON_RUN_AS_NODE = "1" }',
    'startup_timeout_sec = 25',
    '',
  ].join('\n');
  if (previous === undefined) {
    await writeFile(config, toml, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } else if (previous !== toml) {
    await replacePrivateFile(config, toml);
  }

  const token = `daxe_local_${randomBytes(32).toString('base64url')}`;
  return {
    env: { DAEX_DESKTOP_CODEX_MCP_TOKEN: token },
    publish(baseUrl: string) {
      return replacePrivateFile(connection, JSON.stringify({ url: `${baseUrl}/api/mcp`, token }));
    },
  };
}
