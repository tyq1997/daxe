/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS build hook */
const fs = require('node:fs/promises');
const path = require('node:path');

/**
 * Record the exact files owned by this Daxe installation. The NSIS uninstaller
 * consumes this list and removes only these paths, leaving user-added files
 * and non-empty directories untouched.
 */
module.exports = async function afterPack(context) {
  const root = context.appOutDir;
  const manifestName = 'daxe.install-manifest';
  const files = [];
  const directories = [];

  async function walk(relativePath = '') {
    const absolutePath = path.join(root, relativePath);
    const entries = await fs.readdir(absolutePath, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      if (!relativePath && entry.name === manifestName) continue;

      const childRelative = relativePath
        ? path.join(relativePath, entry.name)
        : entry.name;
      const normalized = childRelative.split(path.sep).join('/');

      if (entry.isDirectory()) {
        directories.push(normalized);
        await walk(childRelative);
      } else if (entry.isFile()) {
        files.push(normalized);
      }
    }
  }

  await walk();

  const lines = [
    ...files.map((file) => `F:${file}`),
    ...directories
      .sort((left, right) => right.split('/').length - left.split('/').length)
      .map((directory) => `D:${directory}`),
  ];

  await fs.writeFile(
    path.join(root, manifestName),
    `${lines.join('\r\n')}\r\n`,
    'ascii',
  );
};
