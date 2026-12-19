#!/usr/bin/env node
// 构建产物自包含：把 catalog.json 复制到 dist/provider（tsc 不处理 JSON）。
import { copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'dist/provider'), { recursive: true });
copyFileSync(resolve(root, 'src/provider/catalog.json'), resolve(root, 'dist/provider/catalog.json'));
console.log('[core] catalog.json -> dist/provider/catalog.json');
