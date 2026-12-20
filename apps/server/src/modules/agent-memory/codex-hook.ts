import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { CodexChat } from '@daex/adapters';
import { nativeCommand } from './native-install.ts';

export async function reviewCodexHook(root: string, agentId: string, confirmation?: string, stillAllowed = () => true) {
  const script = join(root, 'daxe-memory.mjs');
  const source = join(root, 'hooks.json');
  const command = nativeCommand('codex', script);
  const bundled = readFileSync(new URL('./native-hook.mjs', import.meta.url));
  const checkFiles = () => {
    if (!stillAllowed() || !lstatSync(script).isFile() || !lstatSync(source).isFile() ||
        !readFileSync(script).equals(bundled)) throw Error('记忆钩子或授权已变化');
  };
  const fingerprint = (key: string, hash: string) => createHash('sha256')
    .update(JSON.stringify([agentId, command, key, hash])).update(bundled).digest('hex');
  checkFiles();
  // Only the local CLI and its native user profile are eligible. No agent-specified binary, args or env.
  const codex = new CodexChat({ binary: 'codex', cwd: root, acceptCwd: () => false, env: { ...process.env, CODEX_HOME: root } });
  const hook = await codex.reviewPromptHook(realpathSync.native(source), command, confirmation === undefined ? undefined : (key, hash) => {
    checkFiles();
    return confirmation === fingerprint(key, hash);
  });
  checkFiles();
  const current = fingerprint(hook.key, hook.hash);
  if (confirmation !== undefined && current !== confirmation) throw Error('请重新核对命令');
  return { command, fingerprint: current, trusted: hook.trusted };
}
