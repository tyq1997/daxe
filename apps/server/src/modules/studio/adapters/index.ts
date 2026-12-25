import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  StudioAdapterRegistry,
  type StudioAdapter,
  type StudioAdapterDetectResult,
} from '@daex/studio-core';
import type { PortAllocator } from '../ports.ts';
import type { ProcessTreeTracker } from '../process-tree.ts';
import { GenericWebAdapter } from './generic-web.ts';
import { ViteWebAdapter } from './vite-web.ts';

export { StudioAdapterRegistry } from '@daex/studio-core';
export { ViteWebAdapter, type ViteWebAdapterOptions } from './vite-web.ts';
export { GenericWebAdapter, type GenericWebAdapterOptions } from './generic-web.ts';
export {
  classifyViteWebFilePath,
  classifyViteWebChanges,
  classifyGenericWebChanges,
  CompilerOutputParser,
  parseSafeCommandString,
  sanitizeLogLine,
  stripAnsi,
  stripVitePortAndHostArgs,
} from './command-utils.ts';

export interface CreateDefaultRegistryOptions {
  portAllocator?: PortAllocator;
  processTracker?: ProcessTreeTracker;
  startupTimeoutMs?: number;
  onStaticChange?: (sessionId: string, changedFile: string) => void;
}

/** 创建注册了首批 Web 适配器（`vite-web`、`generic-web`）的默认 `StudioAdapterRegistry`。 */
export function createDefaultStudioAdapterRegistry(
  options: CreateDefaultRegistryOptions = {},
): StudioAdapterRegistry {
  const registry = new StudioAdapterRegistry();
  registry.register(
    new ViteWebAdapter({
      portAllocator: options.portAllocator,
      processTracker: options.processTracker,
      startupTimeoutMs: options.startupTimeoutMs,
    }),
  );
  registry.register(
    new GenericWebAdapter({
      portAllocator: options.portAllocator,
      processTracker: options.processTracker,
      startupTimeoutMs: options.startupTimeoutMs,
      onStaticChange: options.onStaticChange,
    }),
  );
  return registry;
}

/** 扫描项目根目录文件与 `package.json`，按置信度选出最佳匹配适配器。 */
export async function detectProjectAdapter(
  registry: StudioAdapterRegistry,
  projectRoot: string,
): Promise<{
  adapter: StudioAdapter;
  detection: StudioAdapterDetectResult;
} | null> {
  const absRoot = resolve(projectRoot);
  if (!existsSync(absRoot)) return null;

  const files: string[] = [];
  for (const entry of readdirSync(absRoot, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    files.push(entry.name);
    if (entry.isDirectory() && (entry.name === 'public' || entry.name === 'src')) {
      try {
        for (const child of readdirSync(join(absRoot, entry.name))) {
          files.push(`${entry.name}/${child}`);
        }
      } catch {
        // 忽略子目录读取错误
      }
    }
  }

  let packageJson: Record<string, unknown> | null = null;
  const pkgPath = join(absRoot, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      packageJson = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    } catch {
      packageJson = null;
    }
  }

  let best: { adapter: StudioAdapter; detection: StudioAdapterDetectResult } | null = null;
  for (const adapter of registry.list()) {
    const detection = await adapter.detect({ projectRoot: absRoot, files, packageJson });
    if (!detection.matched) continue;
    if (!best || detection.confidence > best.detection.confidence) {
      best = { adapter, detection };
    }
  }
  return best;
}
