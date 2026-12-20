#!/usr/bin/env node
// 用仓库内原始模板重建：在标准完成页上增加“创建桌面快捷方式”勾选项。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2] ?? 'D:/dshWorkSpace/daex-release';
const templateDir = join(root, 'node_modules/app-builder-lib/templates/nsis');
const original = join(root, 'apps/desktop/build/assistedInstaller.original.nsh');

let text = readFileSync(original, 'utf8');
text = text.replace(
  [
    '      ${StrContains} $0 "${APP_FILENAME}" $INSTDIR',
    '      ${If} $0 == ""',
    '        StrCpy $INSTDIR "$INSTDIR\\${APP_FILENAME}"',
    '      ${endIf}',
  ].join('\n'),
  [
    '      ; Use a dedicated application directory.',
    '      ${GetFileName} "$INSTDIR" $0',
    '      ${If} $0 != "${APP_FILENAME}"',
    '        StrCpy $INSTDIR "$INSTDIR\\${APP_FILENAME}"',
    '      ${endIf}',
  ].join('\n'),
);
text = text.replace('    !include StrContains.nsh', '    !include FileFunc.nsh');
text = text.replace(
  '  !insertmacro MUI_PAGE_INSTFILES',
  '  !define MUI_PAGE_CUSTOMFUNCTION_SHOW DaxeInstFilesShow\n  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE DaxeInstFilesLeave\n  !insertmacro MUI_PAGE_INSTFILES',
);
text = text.replace(
  '    !insertmacro MUI_PAGE_FINISH',
  [
    '    !define MUI_FINISHPAGE_SHOWREADME',
    '    !define MUI_FINISHPAGE_SHOWREADME_TEXT "创建桌面快捷方式"',
    '    !define MUI_FINISHPAGE_SHOWREADME_FUNCTION "daxeCreateShortcut"',
    '    !insertmacro MUI_PAGE_FINISH',
  ].join('\n'),
);
writeFileSync(join(templateDir, 'assistedInstaller.nsh'), text);
console.log('[package] finish-page shortcut checkbox configured');

// The previous uninstaller removes the executable and desktop shortcut even for
// --updated. The NEW installer must bypass it, including upgrades from 0.2.35.
const section = join(templateDir, 'installSection.nsh');
const before = readFileSync(section, 'utf8').replaceAll('\r\n', '\n');
const first = '!insertmacro uninstallOldVersion SHELL_CONTEXT';
const last = '\nSetOutPath $INSTDIR';
const start = before.indexOf(first);
const end = before.indexOf(last, start);
if (start < 0 || end < 0 || !before.slice(start, end).includes('handleUninstallResult HKEY_CURRENT_USER')) {
  throw new Error('无法识别 NSIS 卸载旧版本流程');
}
const guard = '!insertmacro DaxePrepareUpgrade';
if (!before.includes(guard)) {
  writeFileSync(section, [
    before.slice(0, start),
    guard,
    '${If} $DaxeInPlace != "1"',
    before.slice(start, end),
    '${EndIf}',
    before.slice(end),
  ].join('\n'));
}

const extractOriginal = join(root, 'apps/desktop/build/extractAppPackage.original.nsh');
const extractText = readFileSync(extractOriginal, 'utf8');
const decompress = extractText.indexOf('!macro decompress');
if (decompress < 0) throw new Error('找不到 NSIS 解压步骤');
// Never fall back to copying a partial extraction over the live installation.
writeFileSync(join(templateDir, 'include/extractAppPackage.nsh'), extractText.slice(0, decompress) + [
  '!macro decompress',
  '  !insertmacro DaxeStageAndInstall "$PLUGINSDIR\\app-$packageArch.7z"',
  '!macroend',
  '',
].join('\n'));
console.log('[package] staged NSIS upgrade configured');
