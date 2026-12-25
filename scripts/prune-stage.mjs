#!/usr/bin/env node
// 精简 stage/server：移除源码/类型/测试/文档/临时 deploy 目录，保留运行时 JS、native 与 SQL。
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2];
if (!root) throw new Error('usage: prune-stage.mjs <stage-server>');

const dropFile = (name) =>
  /\.(map|d\.ts|test\.js|test\.ts)$/i.test(name) ||
  /^(README|CHANGELOG|HISTORY|CONTRIBUTING)(\.|$)/i.test(name) ||
  /^SECURITY\.md$/i.test(name) ||
  /^(\.deploy-|tsconfig|\.eslintrc|\.prettierrc)/i.test(name);

const isPreservedRuntimeAssetDir = (dirPath) => {
  const normalized = dirPath.replace(/\\/g, '/');
  return (
    normalized.endsWith('/@daex/studio-templates/templates') ||
    normalized.endsWith('/@daex/studio-templates/design-presets')
  );
};

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      // @daex/studio-templates 的 templates/ 与 design-presets/ 是运行时脚手架资产（含 README.md / tsconfig.json / DESIGN.md），严禁裁剪。
      if (isPreservedRuntimeAssetDir(p)) {
        continue;
      }
      if (
        entry.name === 'test' ||
        entry.name === 'tests' ||
        entry.name === 'docs' ||
        entry.name === '.github' ||
        entry.name === 'examples' ||
        entry.name.startsWith('.deploy-')
      ) {
        rmSync(p, { recursive: true, force: true });
        continue;
      }
      walk(p);
    } else if (dropFile(entry.name)) {
      rmSync(p, { force: true });
    }
  }
}

// 根目录下的 src/、临时 deploy 不需要进安装包
for (const name of readdirSync(root)) {
  if (name === 'src' || name === '.data' || name.startsWith('.deploy-')) {
    rmSync(join(root, name), { recursive: true, force: true });
  }
}
walk(root);
console.log('[package] stage/server pruned');
