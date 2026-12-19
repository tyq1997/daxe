import { cpSync } from 'node:fs';
import ts from 'typescript';

// verify 为本轮构建一份 Web 快照。用例各用自己的目录，单独执行时仍可独立编译。
export function emitWeb(parsed: ts.ParsedCommandLine, outDir: string) {
  const cache = process.env.DAEX_TEST_WEB_BUILD;
  if (cache) {
    cpSync(cache, outDir, { recursive: true });
    return;
  }
  const program = ts.createProgram(parsed.fileNames, { ...parsed.options, outDir, noEmit: false });
  if (program.emit().emitSkipped) throw new Error('tsc emit failed');
}
