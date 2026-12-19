import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { applyInheritedDshEnv } from './modules/agents/dsh-credential-env.ts';

const config = loadConfig();
// 只要 DSH 自己有模型凭据，Daxe 就直接沿用，不需要用户再填一次 key。
// 必须在拷贝 env 之前做：派单拉起的 DSH 子进程继承的是 process.env。
const inheritedKeys = applyInheritedDshEnv(process.env);
const env = { ...process.env };
// This credential is consumed only by the MCP listener for this launch.
delete process.env['DAEX_DESKTOP_CODEX_MCP_TOKEN'];
const app = buildApp({ config, env, nativeCatalogPrewarm: true });
if (inheritedKeys.length) {
  app.log.info({ keys: inheritedKeys }, 'inherited model credentials from DSH');
}

// The packaged desktop parent can finish starting Honcho after the API is up.
if (process.send && config.authEnabled && env['DAEX_ENABLE_LOCAL_MCP'] === '1') {
  process.on('message', (message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const update = message as { type?: string; env?: NodeJS.ProcessEnv };
    if (update.type !== 'local-honcho-ready' || update.env?.['DAEX_HONCHO_BASE_URL'] !== 'http://127.0.0.1:38742') return;
    const key = update.env['DAEX_HONCHO_API_KEY'];
    if (typeof key !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(key)) return;
    env['DAEX_HONCHO_BASE_URL'] = update.env['DAEX_HONCHO_BASE_URL'];
    env['DAEX_HONCHO_API_KEY'] = key;
    env['DAEX_HONCHO_WORKSPACE_PREFIX'] = update.env['DAEX_HONCHO_WORKSPACE_PREFIX'];
    env['DAEX_HONCHO_TIMEOUT_MS'] = update.env['DAEX_HONCHO_TIMEOUT_MS'];
  });
}

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
  } finally {
    process.exit(0);
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}

const host = env['HOST']?.trim() || '127.0.0.1';
app.listen({ host, port: config.port }).catch((error: unknown) => {
  app.log.error({ err: error }, 'failed to start server');
  process.exit(1);
});
