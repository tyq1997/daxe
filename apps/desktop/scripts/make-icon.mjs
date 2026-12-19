import { fileURLToPath } from 'node:url';
import { convertIcon } from 'app-builder-lib/out/util/iconConverter.js';

// The PNG is the supplied brand master. Use the same ICO encoder as electron-builder.
const directory = fileURLToPath(new URL('../build/', import.meta.url));
const { icons } = await convertIcon({
  sources: ['icon.png'],
  fallbackSources: [],
  roots: [directory],
  format: 'ico',
  outDir: directory,
});
if (!icons.length) throw new Error('Could not generate icon.ico from build/icon.png');
